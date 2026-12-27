import { defineConfig, loadEnv, transformWithEsbuild, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import postcss from "postcss";
import presetEnv from "postcss-preset-env";
import { transform as lightningTransform } from "lightningcss";
import ts from "typescript";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MODERN_CSS_TARGETS,
  buildCascadeLayerPadScaffold,
  createStripPadScaffoldPlugin,
  findLegacyMainCssAsset,
  foldPropertiesLayer,
  legacyCss,
  legacyValueFallbacks,
  measureMainCssCascadeLayers,
} from "./scripts/legacy-css";

const host = process.env.TAURI_DEV_HOST;
const projectRoot = fileURLToPath(new URL(".", import.meta.url));
const normalizePath = (p: string) => p.replace(/\\/g, "/");
const abs = (rel: string) => normalizePath(path.resolve(projectRoot, rel));
const hash8 = (content: string | Uint8Array) =>
  createHash("sha256").update(content).digest("hex").slice(0, 8);

const { version: standardVersion } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };
const { version: tvVersion } = JSON.parse(
  readFileSync(new URL("./src-tauri/tauri.tv.conf.json", import.meta.url), "utf8"),
) as { version?: string };

function walkFiles(dir: string, matcher: RegExp, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, matcher, out);
    else if (matcher.test(entry.name)) out.push(full);
  }
  return out;
}

function collectI18nKeysFromFiles(files: string[]): Set<string> {
  const keys = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (!/\b(?:tr|N_|t)\s*\(/.test(text)) continue;
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "tr" || node.expression.text === "N_" || node.expression.text === "t") &&
        node.arguments.length >= 1
      ) {
        const first = node.arguments[0];
        if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
          keys.add(first.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return keys;
}

function collectEditionI18nKeys(isTv: boolean): Set<string> {
  const srcRoot = path.join(projectRoot, "src");
  const tvDir = normalizePath(path.join(srcRoot, "tv")) + "/";
  const basePack = JSON.parse(
    readFileSync(path.join(projectRoot, "i18n/packs/zh-CN.json"), "utf8"),
  ) as { messages: Record<string, string> };

  const files = isTv
    ? [
        ...walkFiles(path.join(srcRoot, "tv"), /\.(ts|tsx)$/),
        ...walkFiles(path.join(srcRoot, "shared"), /\.(ts|tsx)$/),
        ...walkFiles(path.join(srcRoot, "features/library"), /\.(ts|tsx)$/),
        ...walkFiles(path.join(srcRoot, "features/playback"), /\.(ts|tsx)$/),
        path.join(srcRoot, "app/startup/LaunchAnimation.tsx"),
      ]
    : walkFiles(srcRoot, /\.(ts|tsx)$/).filter(
        (file) => !normalizePath(file).startsWith(tvDir),
      );

  const keys = collectI18nKeysFromFiles(files);
  if (isTv) {
    for (const key of Object.keys(basePack.messages)) {
      if (key.startsWith("error.")) keys.add(key);
    }
  }
  // Preserve any key whose zh-CN text appears verbatim in Rust IPC errors/statuses (`trDynamic`).
  const rustSrc = walkFiles(path.join(projectRoot, "src-tauri/src"), /\.rs$/)
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  for (const [key, value] of Object.entries(basePack.messages)) {
    if (keys.has(key)) continue;
    if (value.length >= 2 && rustSrc.includes(`"${value}"`)) {
      keys.add(key);
    }
  }
  return keys;
}

function pruneI18nMessages(
  packPath: string,
  allowedKeys: Set<string>,
): Record<string, string> {
  const parsed = JSON.parse(readFileSync(packPath, "utf8")) as {
    messages?: Record<string, string>;
  };
  const messages = parsed.messages ?? {};
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(messages)) {
    if (allowedKeys.has(key)) filtered[key] = value;
  }
  return filtered;
}

function editionI18nPrunePlugin(isTv: boolean): Plugin {
  let allowedKeys: Set<string> | null = null;
  const getAllowedKeys = () => (allowedKeys ??= collectEditionI18nKeys(isTv));
  return {
    name: "hghubx-edition-i18n-prune",
    apply: "build",
    enforce: "pre",
    load(id) {
      const clean = normalizePath(id.split("?")[0]);
      if (!/\/i18n\/packs\/(zh-CN|zh-TW|en)\.json$/.test(clean)) return null;
      const filtered = pruneI18nMessages(clean, getAllowedKeys());
      return JSON.stringify({ messages: filtered });
    },
  };
}

/**
 * Wrap all unlayered shared and feature stylesheets in `@layer components` for Standard builds,
 * so cascade layers stay cleanly ordered (`properties, theme, base, components, utilities`) without
 * exploding unlayered rules into depth-5 `:not(#\#)` chains or introducing `@layer` into TV CSS.
 * Always declare the canonical layer order first so imports evaluated before `src/index.css`
 * (such as `launch.css`) can never register `components` ahead of `base`.
 */
function standardCssLayerPlugin(): Plugin {
  const targets = new Set([
    abs("src/styles/quick-language-bar.css"),
    abs("src/styles/usage-agreement.css"),
    abs("src/styles/launch.css"),
    abs("src/app/shell/desktop-chrome.css"),
    abs("src/features/settings/about-view.css"),
    abs("src/features/settings/language-settings.css"),
    abs("src/features/settings/release-notes.css"),
    abs("src/features/settings/source-checkbox.css"),
    abs("src/features/settings/source-manager.css"),
    abs("src/features/settings/tv-qr-sync.css"),
    abs("src/features/settings/update-about.css"),
    abs("src/shared/ui/source-transfer-progress.css"),
    abs("src/styles/ambient-glow.css"),
    abs("src/styles/content-preferences.css"),
    abs("src/styles/post-player.css"),
    abs("src/styles/super-resolution.css"),
    abs("src/styles/video-details.css"),
  ]);
  return {
    name: "hghubx-standard-css-layers",
    enforce: "pre",
    transform(code, id) {
      const clean = normalizePath(id.split("?")[0]);
      if (!targets.has(clean)) return null;
      if (/@layer\b/.test(code)) return null;
      return {
        code: `@layer properties, theme, base, components, utilities;\n@layer components {\n${code}\n}\n`,
        map: null,
      };
    },
  };
}

const stripPadScaffold = createStripPadScaffoldPlugin("(?:duo|md3)");

const IOS_DUO_ASSET_PLACEHOLDER = "__HGHUBX_IOS_DUO_CSS_ASSET__";
const IOS_DUO_LEGACY_ASSET_PLACEHOLDER = "__HGHUBX_IOS_DUO_CSS_LEGACY_ASSET__";
const ANDROID_MD3_ASSET_PLACEHOLDER = "__HGHUBX_ANDROID_MD3_CSS_ASSET__";
const ANDROID_MD3_LEGACY_ASSET_PLACEHOLDER = "__HGHUBX_ANDROID_MD3_CSS_LEGACY_ASSET__";
const ANDROID_MD3_CSS_FILES = [
  "src/styles/md3-tokens.css",
  "src/styles/md3-chrome.css",
  "src/styles/md3-controls.css",
  "src/styles/md3-overlays.css",
  "src/styles/md3-surfaces.css",
  "src/styles/md3-feedback.css",
] as const;

/**
 * Emit `src/styles/ios-duo.css` as standalone modern + legacy CSS assets outside `style-*.css`,
 * loaded lazily only when a foldable/tablet/Duo posture activates (`layout.active`).
 * Runs after `legacyCss` (`enforce: "post"`) so `ios-duo-legacy-*.css` matches the exact unlayered
 * `:not(#\#)` specificity rank of `style-legacy-*.css`, while `ios-duo-*.css` stays pure modern CSS.
 */
function iosDuoCssAssetPlugins(): Plugin[] {
  const runtimeDiagPath = abs("src/shared/diagnostics/runtimeDiagnostics.ts");
  const iosDuoSrcPath = abs("src/styles/ios-duo.css");

  const preparePlugin: Plugin = {
    name: "hghubx-ios-duo-css-prepare",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      const clean = normalizePath(id.split("?")[0]);
      if (clean !== runtimeDiagPath || !code.includes("__HGHUBX_IOS_DUO_CSS__")) return null;
      return {
        code: code
          .replace(
            /(?<!declare\s+const\s+)\b__HGHUBX_IOS_DUO_CSS_LEGACY__\b/g,
            JSON.stringify(IOS_DUO_LEGACY_ASSET_PLACEHOLDER),
          )
          .replace(
            /(?<!declare\s+const\s+)\b__HGHUBX_IOS_DUO_CSS__\b/g,
            JSON.stringify(IOS_DUO_ASSET_PLACEHOLDER),
          ),
        map: null,
      };
    },
  };

  // Emit after legacyCss (enforce:"post") so we read the final unlayered `:not(#\#)` depth from `style-legacy-*.css`.
  const emitPlugin: Plugin = {
    name: "hghubx-ios-duo-css-emit",
    apply: "build",
    enforce: "post",
    async generateBundle(_, bundle) {
      const legacyMain = findLegacyMainCssAsset(bundle);
      let unlayeredNotDepth = 0;
      if (legacyMain) {
        const cssText =
          typeof legacyMain.source === "string"
            ? legacyMain.source
            : Buffer.from(legacyMain.source).toString("utf8");
        for (const match of cssText.matchAll(/(?::not\(#\\#\))+/g)) {
          const depth = match[0].length / 9;
          if (depth > unlayeredNotDepth) unlayeredNotDepth = depth;
        }
      }

      const raw = readFileSync(iosDuoSrcPath, "utf8");

      const modernMinified = lightningTransform({
        filename: "ios-duo.css",
        code: Buffer.from(raw),
        targets: MODERN_CSS_TARGETS,
        minify: true,
      }).code;

      const padNames = Array.from({ length: unlayeredNotDepth }, (_, i) => `__hg_duo_pad_${i}`);
      const padScaffold = padNames.length
        ? `@layer ${padNames.join(", ")};\n${padNames.map((name, i) => `@layer ${name} { .__hg-duo-pad-${i} { opacity: 1; } }`).join("\n")}\n`
        : "";

      const legacyResult = await postcss([
        legacyValueFallbacks,
        presetEnv({
          browsers: ["Chrome >= 66", "Safari >= 13"],
          stage: 2,
          features: {
            "cascade-layers": unlayeredNotDepth > 0,
            "nesting-rules": true,
            "custom-properties": false,
            "focus-visible-pseudo-class": false,
            "focus-within-pseudo-class": false,
            "has-pseudo-class": false,
          },
        }),
        stripPadScaffold,
      ]).process(`${padScaffold}${raw}`, { from: iosDuoSrcPath, map: false });
      for (const warning of legacyResult.warnings()) this.warn(warning.toString());

      const legacyMinified = lightningTransform({
        filename: "ios-duo-legacy.css",
        code: Buffer.from(legacyResult.css),
        targets: { chrome: 66 << 16, safari: 13 << 16 },
        minify: true,
      }).code;

      const modernFileName = `assets/ios-duo-${hash8(modernMinified)}.css`;
      const legacyFileName = `assets/ios-duo-legacy-${hash8(legacyMinified)}.css`;
      this.emitFile({ type: "asset", fileName: modernFileName, source: modernMinified });
      this.emitFile({ type: "asset", fileName: legacyFileName, source: legacyMinified });

      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") continue;
        if (item.code.includes(IOS_DUO_ASSET_PLACEHOLDER)) {
          item.code = item.code.replaceAll(IOS_DUO_ASSET_PLACEHOLDER, modernFileName);
        }
        if (item.code.includes(IOS_DUO_LEGACY_ASSET_PLACEHOLDER)) {
          item.code = item.code.replaceAll(IOS_DUO_LEGACY_ASSET_PLACEHOLDER, legacyFileName);
        }
      }
    },
  };

  return [preparePlugin, emitPlugin];
}

/**
 * Emit the 6 Android-only MD3 stylesheets (`src/styles/md3-*.css`) as standalone modern + legacy
 * CSS assets outside `style-*.css`, avoiding MD3 / `html.theme-dynamic` overhead on iOS, desktop,
 * HarmonyOS, Linux, and classic-mode Android. Runs after `legacyCss` (`enforce: "post"`) so
 * `md3-legacy-*.css` matches the exact `:not(#\#)` rank of `style-legacy-*.css`, while `md3-*.css`
 * keeps native `@layer` with zero `:not(#\#)` inflation.
 */
function androidMd3CssAssetPlugins(): Plugin[] {
  const runtimeDiagPath = abs("src/shared/diagnostics/runtimeDiagnostics.ts");
  const md3SrcPaths = ANDROID_MD3_CSS_FILES.map((rel) => abs(rel));

  const preparePlugin: Plugin = {
    name: "hghubx-android-md3-css-prepare",
    apply: "build",
    enforce: "pre",
    transform(code, id) {
      const clean = normalizePath(id.split("?")[0]);
      if (clean !== runtimeDiagPath || !code.includes("__HGHUBX_ANDROID_MD3_CSS__")) return null;
      return {
        code: code
          .replace(
            /(?<!declare\s+const\s+)\b__HGHUBX_ANDROID_MD3_CSS_LEGACY__\b/g,
            JSON.stringify(ANDROID_MD3_LEGACY_ASSET_PLACEHOLDER),
          )
          .replace(
            /(?<!declare\s+const\s+)\b__HGHUBX_ANDROID_MD3_CSS__\b/g,
            JSON.stringify(ANDROID_MD3_ASSET_PLACEHOLDER),
          ),
        map: null,
      };
    },
  };

  const emitPlugin: Plugin = {
    name: "hghubx-android-md3-css-emit",
    apply: "build",
    enforce: "post",
    async generateBundle(_, bundle) {
      const legacyMain = findLegacyMainCssAsset(bundle);
      if (!legacyMain) {
        throw new Error("androidMd3CssAssetPlugins: legacy main CSS asset not found in bundle");
      }
      const legacyMainCss =
        typeof legacyMain.source === "string"
          ? legacyMain.source
          : Buffer.from(legacyMain.source).toString("utf8");

      const layers = measureMainCssCascadeLayers(legacyMainCss);
      const padScaffold = buildCascadeLayerPadScaffold(layers, "md3");

      const combined = md3SrcPaths.map((p) => readFileSync(p, "utf8")).join("\n");

      const modernMinified = lightningTransform({
        filename: "md3.css",
        code: Buffer.from(combined),
        targets: MODERN_CSS_TARGETS,
        minify: true,
      }).code;

      const legacyResult = await postcss([
        foldPropertiesLayer,
        legacyValueFallbacks,
        presetEnv({
          browsers: ["Chrome >= 66", "Safari >= 13"],
          stage: 2,
          features: {
            "cascade-layers": true,
            "nesting-rules": true,
            "custom-properties": false,
            "focus-visible-pseudo-class": false,
            "focus-within-pseudo-class": false,
            "has-pseudo-class": false,
          },
        }),
        stripPadScaffold,
      ]).process(`${padScaffold}\n${combined}`, { from: md3SrcPaths[0], map: false });
      for (const warning of legacyResult.warnings()) this.warn(warning.toString());

      const legacyMinified = lightningTransform({
        filename: "md3-legacy.css",
        code: Buffer.from(legacyResult.css),
        targets: { chrome: 66 << 16, safari: 13 << 16 },
        minify: true,
      }).code;

      const modernFileName = `assets/md3-${hash8(modernMinified)}.css`;
      const legacyFileName = `assets/md3-legacy-${hash8(legacyMinified)}.css`;
      this.emitFile({ type: "asset", fileName: modernFileName, source: modernMinified });
      this.emitFile({ type: "asset", fileName: legacyFileName, source: legacyMinified });

      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") continue;
        if (item.code.includes(ANDROID_MD3_ASSET_PLACEHOLDER)) {
          item.code = item.code.replaceAll(ANDROID_MD3_ASSET_PLACEHOLDER, modernFileName);
        }
        if (item.code.includes(ANDROID_MD3_LEGACY_ASSET_PLACEHOLDER)) {
          item.code = item.code.replaceAll(ANDROID_MD3_LEGACY_ASSET_PLACEHOLDER, legacyFileName);
        }
      }
    },
  };

  return [preparePlugin, emitPlugin];
}

const TV_HLS_LOADER_ID = "\0hghubx:tv-hls-loader";

function tvBundleSlimPlugin(): Plugin {
  const stubs = new Map<string, string>([
    [
      abs("src/features/playback/SuperResolutionCanvas.tsx"),
      "export default function SuperResolutionCanvas() { return null; }\n",
    ],
    [
      abs("src/features/playback/AmbientGlow.tsx"),
      "export function isAmbientGlowSupported() { return false; }\nexport default function AmbientGlow() { return null; }\n",
    ],
    [
      abs("src/features/playback/balanceVolume.ts"),
      "export function isBalanceVolumeSupported() { return false; }\nexport function setBalanceVolume() {}\nexport function disposeBalanceVolume() {}\nexport function getBalanceVolumeMetrics() { return null; }\n",
    ],
    [
      abs("src/app/shell/DesktopChrome.tsx"),
      "export function DesktopWindowBar() { return null; }\nexport function DesktopTitleBar() { return null; }\nexport function DesktopRail() { return null; }\nexport function ResizeHandles() { return null; }\n",
    ],
    [
      abs("src/app/shell/DesktopWindowBar.tsx"),
      "export function DesktopWindowBar() { return null; }\nexport function ResizeHandles() { return null; }\n",
    ],
    [
      abs("src/shared/diagnostics/layoutDiagnostics.ts"),
      "export function installLayoutDiagnostics() {}\n",
    ],
  ]);

  const videoSurfacePath = abs("src/features/playback/VideoSurface.tsx");
  const packsPath = abs("src/shared/i18n/packs.ts");

  let hlsAsset: { fileName: string; source: string } | null = null;
  let i18nAssets: { locale: "zh-TW" | "en"; fileName: string; source: string }[] = [];
  let i18nScriptMap: Record<string, string> = {};

  return {
    name: "hghubx-tv-bundle-slim",
    apply: "build",
    enforce: "pre",
    async buildStart() {
      // 1. Emit Chrome 52-compatible classic UMD hls.min.js asset (exposes window.Hls,
      // including AudioTrackController/AudioStreamController for #EXT-X-MEDIA:TYPE=AUDIO).
      const hlsRaw = readFileSync(
        path.join(projectRoot, "node_modules/hls.js/dist/hls.min.js"),
        "utf8",
      );
      const hlsCompiled = await transformWithEsbuild(hlsRaw, "hls.min.js", {
        loader: "js",
        target: "chrome52",
        minify: true,
      });
      hlsAsset = {
        fileName: `assets/hls.${hash8(hlsCompiled.code)}.min.js`,
        source: hlsCompiled.code,
      };

      // 2. Emit TV-pruned zh-TW & en locale packs as classic <script> assets (CSP-safe without fetch()).
      const tvKeys = collectEditionI18nKeys(true);
      i18nAssets = [];
      i18nScriptMap = {};
      for (const locale of ["zh-TW", "en"] as const) {
        const filtered = pruneI18nMessages(
          path.join(projectRoot, `i18n/packs/${locale}.json`),
          tvKeys,
        );
        const code = `(function(){var g=typeof window!=="undefined"?window:self;g.__HGHUBX_I18N_PACKS__=g.__HGHUBX_I18N_PACKS__||{};g.__HGHUBX_I18N_PACKS__[${JSON.stringify(locale)}]=${JSON.stringify(filtered)};})();`;
        const fileName = `assets/i18n-${locale}-${hash8(code)}.js`;
        i18nAssets.push({ locale, fileName, source: code });
        i18nScriptMap[locale] = fileName;
      }
    },
    async resolveId(source, importer, options) {
      if (source === TV_HLS_LOADER_ID) return TV_HLS_LOADER_ID;
      if (source.startsWith("\0")) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const clean = normalizePath(resolved.id.split("?")[0]);
      if (stubs.has(clean)) return `\0tv-stub:${clean}`;
      return null;
    },
    load(id) {
      if (id.startsWith("\0tv-stub:")) {
        return stubs.get(id.slice("\0tv-stub:".length)) ?? null;
      }
      if (id === TV_HLS_LOADER_ID) {
        const fileName = hlsAsset?.fileName ?? "assets/hls.min.js";
        return `
let pending = null;
export function loadTvHls() {
  if (typeof window !== "undefined" && window.Hls) {
    return Promise.resolve({ default: window.Hls });
  }
  if (pending) return pending;
  pending = new Promise(function (resolve, reject) {
    if (typeof document === "undefined") {
      pending = null;
      reject(new Error("document unavailable"));
      return;
    }
    var base = import.meta.env.BASE_URL || "/";
    var src = (base.endsWith("/") ? base : base + "/") + ${JSON.stringify(fileName)};
    var script = document.createElement("script");
    script.async = true;
    script.src = src;
    script.onload = function () {
      if (window.Hls) {
        resolve({ default: window.Hls });
      } else {
        pending = null;
        script.remove();
        reject(new Error("hls.js global missing"));
      }
    };
    script.onerror = function () {
      pending = null;
      script.remove();
      reject(new Error("Failed to load hls.js"));
    };
    document.head.appendChild(script);
  });
  return pending;
}
`;
      }
      return null;
    },
    transform(code, id) {
      const clean = normalizePath(id.split("?")[0]);
      if (clean === videoSurfacePath && /(?<!typeof\s+)import\(\s*["']hls\.js["']\s*\)/.test(code)) {
        const rewritten = code.replace(/(?<!typeof\s+)import\(\s*["']hls\.js["']\s*\)/g, "__hghubxLoadTvHls()");
        return {
          code: `import { loadTvHls as __hghubxLoadTvHls } from ${JSON.stringify(TV_HLS_LOADER_ID)};\n${rewritten}`,
          map: null,
        };
      }
      if (clean === packsPath && code.includes("__HGHUBX_TV_I18N_SCRIPTS__")) {
        return {
          code: code.replace(/(?<!declare\s+const\s+)\b__HGHUBX_TV_I18N_SCRIPTS__\b/g, JSON.stringify(i18nScriptMap)),
          map: null,
        };
      }
      return null;
    },
    generateBundle() {
      if (hlsAsset) {
        this.emitFile({ type: "asset", fileName: hlsAsset.fileName, source: hlsAsset.source });
      }
      for (const item of i18nAssets) {
        this.emitFile({ type: "asset", fileName: item.fileName, source: item.source });
      }
    },
  };
}

// React 19's event delegation calls Event.prototype.composedPath (Chrome 53+),
// which Android 7.1 / WebView 52 lacks. Keep the ES5 polyfill in the same
// pre-bundle shim so shared source files remain untouched.
const TV_COMPOSEDPATH_SHIM =
  '<script>if(typeof Event!=="undefined"&&!Event.prototype.composedPath){Object.defineProperty(Event.prototype,"composedPath",{configurable:true,writable:true,value:function(){var a=[],n=this&&this.target;while(n){a.push(n);if(n===window)break;n=n.parentNode||(n.nodeType===11&&n.host?n.host:(n===document?window:null));}return a;}});}</script>';

// Android 7.1 / WebView 52 lacks Object.getOwnPropertyDescriptors, which esbuild's TV IIFE preamble captures above legacyRuntime.ts.
const TV_PRE_BUNDLE_SHIM =
  '<script>if(!Object.getOwnPropertyDescriptors){Object.defineProperty(Object,"getOwnPropertyDescriptors",{configurable:true,writable:true,value:function(t){if(t==null)throw new TypeError("Cannot convert undefined or null to object");var o=Object(t),r={};function d(k){var x=Object.getOwnPropertyDescriptor(o,k);if(x!==undefined)Object.defineProperty(r,k,{value:x,enumerable:true,configurable:true,writable:true});}Object.getOwnPropertyNames(o).forEach(d);if(Object.getOwnPropertySymbols)Object.getOwnPropertySymbols(o).forEach(d);return r;}});}</script>' +
  TV_COMPOSEDPATH_SHIM;

function tvClassicScriptPlugin(): Plugin {
  return {
    name: "hghubx-tv-classic-script",
    apply: "build",
    enforce: "post",
    transformIndexHtml(html) {
      // Classic IIFE entry avoids <script type="module"> (Chromium 61+) and dynamic import() (Chromium 63+),
      // letting TV builds run down to Android 7.1 WebView (Chromium 52) alongside scripts/patch-tv-apk.py.
      return html
        .replace(/<link\s+rel="modulepreload"[^>]*>\s*/gi, "")
        .replace(
          /<script\s+type="module"(?:\s+crossorigin)?\s+src="([^"]+)"><\/script>/gi,
          `${TV_PRE_BUNDLE_SHIM}\n    <script defer src="$1"></script>`,
        );
    },
  };
}

const HLS_WORKER_DEV_FILE = "assets/hls.worker.js";

/**
 * Emit `hls.js/dist/hls.worker.js` as a standalone static asset for Standard builds
 * (and serve it in Vite dev) so `hls.mjs` runs MPEG-TS/fMP4 transmuxing off the
 * main thread via `config.workerPath`. TV builds already use UMD `hls.min.js`
 * with its embedded blob worker and leave `__HGHUBX_HLS_WORKER_PATH__` empty.
 */
function hlsWorkerAssetPlugin(isBuild: boolean): Plugin {
  const videoSurfacePath = abs("src/features/playback/VideoSurface.tsx");
  const workerSrcPath = path.join(projectRoot, "node_modules/hls.js/dist/hls.worker.js");
  let workerAsset: { fileName: string; source: string } | null = null;
  let devSource: string | null = null;

  return {
    name: "hghubx-hls-worker-asset",
    enforce: "pre",
    async buildStart() {
      if (!isBuild) return;
      const raw = readFileSync(workerSrcPath, "utf8");
      const compiled = await transformWithEsbuild(raw, "hls.worker.js", {
        loader: "js",
        target: ["chrome66", "safari14.1"],
        minify: true,
      });
      workerAsset = {
        fileName: `assets/hls.worker.${hash8(compiled.code)}.js`,
        source: compiled.code,
      };
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "").split("?")[0];
        if (!pathname.endsWith(`/${HLS_WORKER_DEV_FILE}`)) {
          next();
          return;
        }
        if (devSource === null) {
          devSource = readFileSync(workerSrcPath, "utf8");
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.end(devSource);
      });
    },
    transform(code, id) {
      if (!isBuild || !workerAsset) return null;
      const clean = normalizePath(id.split("?")[0]);
      if (clean !== videoSurfacePath || !code.includes("__HGHUBX_HLS_WORKER_PATH__")) return null;
      return {
        code: code.replace(
          /(?<!declare\s+const\s+)\b__HGHUBX_HLS_WORKER_PATH__\b/g,
          JSON.stringify(workerAsset.fileName),
        ),
        map: null,
      };
    },
    generateBundle() {
      if (workerAsset) {
        this.emitFile({ type: "asset", fileName: workerAsset.fileName, source: workerAsset.source });
      }
    },
  };
}

export default defineConfig(({ mode, command }) => {
  // Android TV 构建期指定 VITE_APP_EDITION=tv（scripts/build-android-tv.mjs 注入）；
  // 其余情况（含未设置）维持现有标准入口 src/main.tsx，构建行为不变。
  const edition =
    process.env.VITE_APP_EDITION ||
    loadEnv(mode, process.cwd(), "VITE_").VITE_APP_EDITION;
  const isTv = edition === "tv";
  const isBuild = command === "build";
  const appVersion = isTv ? (tvVersion || standardVersion) : standardVersion;
  const [iosDuoPrepare, iosDuoEmit] = iosDuoCssAssetPlugins();
  const [androidMd3Prepare, androidMd3Emit] = androidMd3CssAssetPlugins();

  const extraDefines: Record<string, string> = {};
  if (!isBuild || isTv) {
    extraDefines.__HGHUBX_IOS_DUO_CSS__ = JSON.stringify("");
    extraDefines.__HGHUBX_IOS_DUO_CSS_LEGACY__ = JSON.stringify("");
    extraDefines.__HGHUBX_ANDROID_MD3_CSS__ = JSON.stringify("");
    extraDefines.__HGHUBX_ANDROID_MD3_CSS_LEGACY__ = JSON.stringify("");
  }
  if (!isBuild || !isTv) {
    extraDefines.__HGHUBX_TV_I18N_SCRIPTS__ = "null";
  }
  if (isTv) {
    extraDefines.__HGHUBX_HLS_WORKER_PATH__ = JSON.stringify("");
  } else if (!isBuild) {
    extraDefines.__HGHUBX_HLS_WORKER_PATH__ = JSON.stringify(HLS_WORKER_DEV_FILE);
  }

  return {
    resolve: {
      alias: [
        {
          find: "@edition-bootstrap",
          replacement: fileURLToPath(
            new URL(
              isTv ? "./src/tv/bootstrap.tsx" : "./src/main.tsx",
              import.meta.url,
            ),
          ),
        },
        {
          find: /^hls\.js$/,
          replacement: "hls.js/dist/hls.mjs",
        },
      ],
    },
    // optimize:false 让 Tailwind 不做本地 lightningcss 优化，兼容性变换统一交给 legacyCss。
    plugins: [
      editionI18nPrunePlugin(isTv),
      ...(isTv ? [tvBundleSlimPlugin()] : [hlsWorkerAssetPlugin(isBuild), standardCssLayerPlugin(), iosDuoPrepare, androidMd3Prepare]),
      react(),
      tailwindcss({ optimize: false }),
      legacyCss(isTv ? { chrome: 52 } : { chrome: 66, safari: 13 }),
      ...(isTv ? [tvClassicScriptPlugin()] : [iosDuoEmit, androidMd3Emit]),
    ],
    clearScreen: false,
    // 标准版版本号读 package.json，TV 版读 src-tauri/tauri.tv.conf.json，避免界面与打包版本漂移
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
      ...extraDefines,
    },
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
      watch: { ignored: ["**/src-tauri/**"] },
    },
    envPrefix: ["VITE_", "TAURI_ENV_*"],
    worker: {
      // Classic IIFE workers run on Chromium 60-79 WebViews where module workers are absent.
      format: "iife",
    },
    build: {
      // 标准版面向老 Android WebView（Chromium 66）与 iOS 13/14；#138 三设备实测的组合。
      // TV 版全量从本地 APK 加载且无路由懒分包需求，单包经典脚本下探至 Android 7.1 系统 WebView（Chromium 52），
      // 由 esbuild 降级 async/await、对象展开与可选链，并配合 scripts/patch-tv-apk.py 改写 Tauri IPC 引导脚本。
      target: isTv ? "chrome52" : ["chrome66", "safari14.1"],
      cssTarget: isTv ? "chrome52" : ["chrome66", "safari13"],
      // 保持单一主样式表（`ios-duo` 与 `md3` 仍作为按需独立资产发射）：本地 WebView 资产无网络分包收益，
      // 且 `cssCodeSplit: true` 会在进入设置页时并发插入 6 份 `<link rel="stylesheet">` 到已激活样式表之前，
      // 在 Android 12 / MIUI 13 旧版 WebView 触发样式重算与拦截并发闪退。
      cssCodeSplit: false,
      // 禁用 Vite 默认的 modulepreload polyfill：iOS/Safari < 17 等不支持原生
      // <link rel="modulepreload"> 的 WebView 会走 MutationObserver + 无 .catch() 的 fetch()，
      // 触发生产 CSP connect-src（不含 'self'）拦截并抛出未捕获 TypeError 阻塞冷启动；
      // 现代引擎保留原生 <link rel="modulepreload">，旧引擎走原生 import()（由 script-src 'self' 放行）。
      modulePreload: { polyfill: false },
      // legacyCss performs the final minification after compatibility transforms.
      cssMinify: false,
      minify: "esbuild",
      sourcemap: false,
      chunkSizeWarningLimit: isTv ? 2000 : 500,
      rollupOptions: {
        output: isTv
          ? {
              format: "iife",
              inlineDynamicImports: true,
            }
          : {
              manualChunks(id) {
                if (id.includes("node_modules/hls.js")) return "hls";
                if (id.includes("node_modules/@material/material-color-utilities")) return "mcu";
                return undefined;
              },
            },
      },
    },
  };
});
