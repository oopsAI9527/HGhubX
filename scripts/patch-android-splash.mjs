#!/usr/bin/env node
/**
 * 给生成的 Android 工程补上「启动窗口背景色」，消除启动时的背景闪烁。
 *
 * 为什么需要：
 *   Tauri 的 Android 模板主题继承 `Theme.MaterialComponents.DayNight.NoActionBar`，
 *   它的 `android:windowBackground` 是 Material 灰底（暗色 #303030 / 亮色 #FAFAFA）。
 *   而启动动画的背景是深色品牌色 #071218（见 src/styles/launch.css 的 --launch-bg），
 *   于是点开应用会先闪一下灰/白，再跳进启动动画。
 *
 *   这里把窗口首帧背景固定成品牌色，与 index.html 首帧、launch.css 三层对齐。
 *   启动画面本身固定深色，不随系统 DayNight 切换。
 *
 * 用法：
 *   node scripts/patch-android-splash.mjs
 *   （tauri.conf.json 的 beforeBuildCommand 已自动调用，一般不用手动跑）
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const res = join(root, "src-tauri", "gen", "android", "app", "src", "main", "res");

if (!existsSync(res)) {
  console.log("[splash] Android 跳过：gen/android 还没生成（先跑 tauri android init）");
  process.exit(0);
}

// 与 src/styles/launch.css 的 --launch-bg、index.html 首帧背景一致
const BRAND = "#071218";
const THEME = "Theme.hghubx";
const valuesDir = join(res, "values");
const colorsPath = join(valuesDir, "colors.xml");
const pending = new Map();
let themeCount = 0;

function fail(path, message) {
  throw new Error(`[splash] Android XML 结构变化：${path}：${message}`);
}

// Match only this app's simple Tauri resources. Mask comments with spaces so
// offsets still refer to the original XML and commented examples stay intact.
function matches(xml, pattern) {
  const active = xml.replace(/<!--[\s\S]*?-->/g, (comment) => " ".repeat(comment.length));
  return [...active.matchAll(pattern)];
}

function setValue(xml, match, value, path) {
  const start = match.index + match[1].length;
  const end = start + match[2].length;
  const old = xml.slice(start, end);
  if (old.includes("<")) fail(path, "目标值不再是简单文本");
  const updated = old.replace(/^(\s*)[\s\S]*?(\s*)$/, (_, before, after) => `${before}${value}${after}`);
  return xml.slice(0, start) + updated + xml.slice(end);
}

// Qualified styles replace the whole default style; patch every existing copy.
const directories = readdirSync(res, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^values(?:-.+)?$/.test(entry.name))
  .map((entry) => entry.name).sort();
if (!directories.includes("values")) fail(valuesDir, "缺少默认 values 目录");

for (const directory of directories) {
  let directoryThemes = 0;
  let directoryColors = 0;
  const dir = join(res, directory);
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".xml"))
    .map((entry) => join(dir, entry.name)).sort();
  for (const path of files) {
    const original = readFileSync(path, "utf8");
    let xml = original;
    const themeOpenings = matches(xml, /<style\b[^>]*\sname\s*=\s*["']Theme\.hghubx["'][^>]*>/g);
    const themes = matches(xml, /(<style\b[^>]*\sname\s*=\s*["']Theme\.hghubx["'][^>]*>)([\s\S]*?)(<\/style\s*>)/g);
    if (themes.length !== themeOpenings.length) fail(path, `${THEME} 缺少结束标签`);
    directoryThemes += themes.length;
    if (directoryThemes > 1) fail(path, `${directory} 重复定义 ${THEME}`);
    if (themes.length) {
      const theme = themes[0];
      if (/\/\s*>$/.test(theme[1]) || /<\/?style\b/.test(theme[2])) fail(path, `${THEME} 结构变化`);
      const start = theme.index + theme[1].length;
      const end = start + theme[2].length;
      const body = xml.slice(start, end);
      const backgrounds = matches(body, /(<item\b[^>]*\sname\s*=\s*["']android:windowBackground["'][^>]*>)([^<]*)(<\/item\s*>)/g);
      const backgroundOpenings = matches(body, /<item\b[^>]*\sname\s*=\s*["']android:windowBackground["'][^>]*>/g);
      if (backgrounds.length !== backgroundOpenings.length) fail(path, "windowBackground 结构变化");
      if (backgrounds.length > 1) fail(path, `${THEME} 重复定义 windowBackground`);
      let updated;
      if (backgrounds.length) {
        updated = setValue(body, backgrounds[0], "@color/launch_background", path);
      } else {
        const marker = "<!-- Customize your theme here. -->";
        if (!body.includes(marker)) fail(path, `${THEME} 缺少模板插入标记`);
        updated = body.replace(marker, `${marker}\n        <item name="android:windowBackground">@color/launch_background</item>`);
      }
      xml = xml.slice(0, start) + updated + xml.slice(end);
    }

    // Refresh existing qualified colors too, so they cannot override BRAND.
    const colorOpenings = matches(xml, /<color\b[^>]*\sname\s*=\s*["']launch_background["'][^>]*>/g);
    const colors = matches(xml, /(<color\b[^>]*\sname\s*=\s*["']launch_background["'][^>]*>)([^<]*)(<\/color\s*>)/g);
    if (colors.length !== colorOpenings.length) fail(path, "launch_background 结构变化");
    directoryColors += colors.length;
    if (directoryColors > 1) fail(path, `${directory} 重复定义 launch_background`);
    if (colors.length) xml = setValue(xml, colors[0], BRAND, path);
    if (xml !== original) pending.set(path, xml);
  }
  if (directory === "values") {
    if (directoryThemes !== 1) fail(valuesDir, `预期一个默认主题 ${THEME}，找到 ${directoryThemes} 个`);
    if (!directoryColors) {
      let xml = pending.get(colorsPath) ?? (existsSync(colorsPath)
        ? readFileSync(colorsPath, "utf8") : "<resources>\n</resources>\n");
      const ends = matches(xml, /<\/resources\s*>/g);
      if (ends.length !== 1) fail(colorsPath, "缺少唯一的 resources 结束标签");
      const end = ends[0].index;
      xml = xml.slice(0, end) + `    <color name="launch_background">${BRAND}</color>\n` + xml.slice(end);
      pending.set(colorsPath, xml);
    }
  }
  themeCount += directoryThemes;
}

// Parse all targets before writing, so a changed template never leaves only one
// of the day/night variants patched.
for (const [path, xml] of pending) writeFileSync(path, xml);
console.log(`[splash] Android ${themeCount} 个主题背景已对齐 → ${BRAND}（更新 ${pending.size} 个文件）`);

// Translucent modal dialog theme for SourceBrowserFetchActivity so HGhubX remains softly dimmed
// behind the compact verification card instead of flashing an opaque launch-color full screen.
const verifyThemePath = join(valuesDir, "browser_verify_theme.xml");
const verifyThemeXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.hghubx.BrowserVerify" parent="Theme.hghubx">
        <item name="android:windowIsTranslucent">true</item>
        <item name="android:windowBackground">@android:color/transparent</item>
        <item name="android:colorBackgroundCacheHint">@null</item>
        <item name="android:backgroundDimEnabled">false</item>
        <item name="android:windowAnimationStyle">@android:style/Animation</item>
    </style>
</resources>
`;
if (!existsSync(verifyThemePath) || readFileSync(verifyThemePath, "utf8") !== verifyThemeXml) {
  writeFileSync(verifyThemePath, verifyThemeXml);
}

const appActivityPath = join(root, "src-tauri", "gen", "android", "app", "src", "main", "java", "com", "hghubx", "app", "MainActivity.kt");
const standardAndroid = existsSync(appActivityPath);

// Also register hghubx://import deep-link, CAMERA and VIBRATE as before.
const manifestPath = join(root, "src-tauri", "gen", "android", "app", "src", "main", "AndroidManifest.xml");
if (standardAndroid && !existsSync(manifestPath)) fail(manifestPath, "标准版缺少 Android manifest");
if (existsSync(manifestPath)) {
  const manifestRaw = readFileSync(manifestPath, "utf8");
  let updatedManifest = manifestRaw;
  if (!standardAndroid && !/android:scheme\s*=\s*["']hghubx["']/.test(updatedManifest)) {
    const deepLinkFilter = `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="hghubx" android:host="import" />
            </intent-filter>`;
    updatedManifest = updatedManifest.replace(/(<\/activity\s*>)/, `${deepLinkFilter}\n        $1`);
  }
  if (!/android\.permission\.CAMERA/.test(updatedManifest)) {
    updatedManifest = updatedManifest.replace(
      /(<application\b)/,
      `    <uses-permission android:name="android.permission.CAMERA" />\n    <uses-feature android:name="android.hardware.camera" android:required="false" />\n    $1`,
    );
  }
  if (!/android\.permission\.VIBRATE/.test(updatedManifest)) {
    updatedManifest = updatedManifest.replace(
      /(<application\b)/,
      `    <uses-permission android:name="android.permission.VIBRATE" />\n    $1`,
    );
  }
  if (!/android\.permission\.CHANGE_WIFI_MULTICAST_STATE/.test(updatedManifest)) {
    updatedManifest = updatedManifest.replace(
      /(<application\b)/,
      `    <uses-permission android:name="android.permission.CHANGE_WIFI_MULTICAST_STATE" />\n    $1`,
    );
  }
  if (!/android\.permission\.ACCESS_NETWORK_STATE/.test(updatedManifest)) {
    updatedManifest = updatedManifest.replace(
      /(<application\b)/,
      `    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />\n    $1`,
    );
  }
  if (standardAndroid) {
    const permission = matches(updatedManifest, /<uses-permission\b[^>]*\sandroid:name\s*=\s*["']android\.permission\.REQUEST_INSTALL_PACKAGES["'][^>]*>/g);
    if (permission.length > 1) fail(manifestPath, "重复声明 Android 更新安装权限");
    if (permission.length === 0) {
      const applications = matches(updatedManifest, /<application\b/g);
      if (applications.length !== 1) fail(manifestPath, "无法定位 Android 应用声明");
      const at = applications[0].index;
      updatedManifest = updatedManifest.slice(0, at) +
        '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />\n    ' +
        updatedManifest.slice(at);
    }

    // On Android 11+, resolve only handlers of the APK MIME type before granting the URI.
    const query = [
      '<intent>',
      '    <action android:name="android.intent.action.VIEW" />',
      '    <data android:mimeType="application/vnd.android.package-archive" />',
      '</intent>',
    ].join("\n        ");
    const queries = matches(updatedManifest, /<queries\b[^>]*>[\s\S]*?<\/queries\s*>/g);
    if (queries.length > 1) fail(manifestPath, "重复声明 Android 包可见性");
    if (queries.length === 0) {
      const applications = matches(updatedManifest, /<application\b/g);
      if (applications.length !== 1) fail(manifestPath, "无法定位 Android 应用声明");
      const at = applications[0].index;
      updatedManifest = updatedManifest.slice(0, at) + "<queries>\n        " + query +
        "\n    </queries>\n    " + updatedManifest.slice(at);
    } else if (!queries[0][0].includes(query)) {
      const at = queries[0].index + queries[0][0].lastIndexOf("</queries");
      updatedManifest = updatedManifest.slice(0, at) + "    " + query +
        "\n    " + updatedManifest.slice(at);
    }

    // Use a separate provider rather than granting the existing log provider more paths.
    const authority = "${applicationId}.hghubx_updates";
    const updateProvider = [
      '<provider',
      '    android:name="com.hghubx.app.HgUpdateFileProvider"',
      '    android:authorities="' + authority + '"',
      '    android:exported="false"',
      '    android:grantUriPermissions="true">',
      '    <meta-data android:name="android.support.FILE_PROVIDER_PATHS"',
      '        android:resource="@xml/hghubx_android_update_paths" />',
      '</provider>',
    ];
    const existing = matches(updatedManifest, /<provider\b[^>]*\sandroid:name\s*=\s*["']com\.hghubx\.app\.HgUpdateFileProvider["'][^>]*>[\s\S]*?<\/provider\s*>/g);
    if (existing.length === 0) {
      if (matches(updatedManifest, /<provider\b[^>]*(?:com\.hghubx\.app\.HgUpdateFileProvider|\.hghubx_updates)/g).length) {
        fail(manifestPath, "Android 更新文件 Provider 声明不完整");
      }
      const closing = matches(updatedManifest, /<\/application\s*>/g);
      if (closing.length !== 1) fail(manifestPath, "无法定位 Android 应用结束标签");
      const at = closing[0].index;
      updatedManifest = updatedManifest.slice(0, at) + "    " +
        updateProvider.join("\n        ") + "\n    " + updatedManifest.slice(at);
    } else if (existing.length !== 1 ||
        existing[0][0].replace(/\s+/g, " ") !== updateProvider.join(" ").replace(/\s+/g, " ")) {
      fail(manifestPath, "Android 更新文件 Provider 与预期范围不一致");
    }

    const updatePathsDir = join(res, "xml");
    const updatePaths = join(updatePathsDir, "hghubx_android_update_paths.xml");
    const updatePathsXml = '<?xml version="1.0" encoding="utf-8"?>\n' +
      '<paths>\n    <cache-path name="hghubx_updates" path="updates/" />\n</paths>\n';
    if (existsSync(updatePaths)) {
      if (readFileSync(updatePaths, "utf8").replace(/\s+/g, " ").trim() !== updatePathsXml.replace(/\s+/g, " ").trim()) {
        fail(updatePaths, "Android 更新文件 Provider 的路径与固定缓存目录不一致");
      }
    } else {
      mkdirSync(updatePathsDir, { recursive: true });
      writeFileSync(updatePaths, updatePathsXml);
    }

    for (const perm of [
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
      "android.permission.POST_NOTIFICATIONS",
    ]) {
      const escaped = perm.replace(/\./g, "\\.");
      const found = matches(
        updatedManifest,
        new RegExp(`<uses-permission\\b[^>]*\\sandroid:name\\s*=\\s*["']${escaped}["'][^>]*>`, "g"),
      );
      if (found.length > 1) fail(manifestPath, `重复声明 Android 权限 ${perm}`);
      if (found.length === 0) {
        const applications = matches(updatedManifest, /<application\b/g);
        if (applications.length !== 1) fail(manifestPath, "无法定位 Android 应用声明");
        const at = applications[0].index;
        updatedManifest = updatedManifest.slice(0, at) +
          `<uses-permission android:name="${perm}" />\n    ` +
          updatedManifest.slice(at);
      }
    }

    const mediaService = [
      '<service',
      '    android:name=".MediaPlaybackService"',
      '    android:exported="false"',
      '    android:foregroundServiceType="mediaPlayback" />',
    ];
    const existingService = matches(
      updatedManifest,
      /<service\b[^>]*\sandroid:name\s*=\s*["'](?:\.|com\.hghubx\.app\.)MediaPlaybackService["'][^>]*\/?>/g,
    );
    if (existingService.length === 0) {
      const closing = matches(updatedManifest, /<\/application\s*>/g);
      if (closing.length !== 1) fail(manifestPath, "无法定位 Android 应用结束标签");
      const at = closing[0].index;
      updatedManifest = updatedManifest.slice(0, at) + "    " +
        mediaService.join("\n        ") + "\n    " + updatedManifest.slice(at);
    } else if (existingService.length !== 1 ||
        existingService[0][0].replace(/\s+/g, " ") !== mediaService.join(" ").replace(/\s+/g, " ")) {
      fail(manifestPath, "Android 媒体播放服务声明与预期范围不一致");
    }

    // Remove legacy standalone SourceBrowserActivity declaration if present from an older build.
    updatedManifest = updatedManifest.replace(
      /\s*<activity\b[^>]*\sandroid:name\s*=\s*["'](?:\.|com\.hghubx\.app\.)SourceBrowserActivity["'][^>]*\/?>/g,
      "",
    );

    const sourceBrowserFetchService = [
      '<service',
      '    android:name=".SourceBrowserFetchService"',
      '    android:exported="false"',
      '    android:process=":source_browser_fetch" />',
    ];
    const legacyFetchService = [
      '<service',
      '    android:name=".SourceBrowserFetchService"',
      '    android:exported="false"',
      '    android:process=":source_browser" />',
    ];
    const existingFetchService = matches(
      updatedManifest,
      /<service\b[^>]*\sandroid:name\s*=\s*["'](?:\.|com\.hghubx\.app\.)SourceBrowserFetchService["'][^>]*\/?>/g,
    );
    if (existingFetchService.length === 0) {
      const closing = matches(updatedManifest, /<\/application\s*>/g);
      if (closing.length !== 1) fail(manifestPath, "无法定位 Android 应用结束标签");
      const at = closing[0].index;
      updatedManifest = updatedManifest.slice(0, at) + "    " +
        sourceBrowserFetchService.join("\n        ") + "\n    " + updatedManifest.slice(at);
    } else if (existingFetchService.length === 1 &&
        existingFetchService[0][0].replace(/\s+/g, " ") === legacyFetchService.join(" ").replace(/\s+/g, " ")) {
      const at = existingFetchService[0].index;
      updatedManifest = updatedManifest.slice(0, at) +
        sourceBrowserFetchService.join("\n        ") +
        updatedManifest.slice(at + existingFetchService[0][0].length);
    } else if (existingFetchService.length !== 1 ||
        existingFetchService[0][0].replace(/\s+/g, " ") !== sourceBrowserFetchService.join(" ").replace(/\s+/g, " ")) {
      fail(manifestPath, "Android 独立源站取页服务声明与预期范围不一致");
    }

    const sourceBrowserFetchActivity = [
      '<activity',
      '    android:name=".SourceBrowserFetchActivity"',
      '    android:exported="false"',
      '    android:process=":source_browser_fetch"',
      '    android:configChanges="orientation|screenSize|smallestScreenSize|screenLayout|keyboardHidden|uiMode"',
      '    android:theme="@style/Theme.hghubx.BrowserVerify" />',
    ];
    const legacyFetchActivities = [
      [
        '<activity',
        '    android:name=".SourceBrowserFetchActivity"',
        '    android:exported="false"',
        '    android:process=":source_browser"',
        '    android:configChanges="orientation|screenSize|smallestScreenSize|screenLayout|keyboardHidden|uiMode"',
        '    android:theme="@style/Theme.hghubx" />',
      ],
      [
        '<activity',
        '    android:name=".SourceBrowserFetchActivity"',
        '    android:exported="false"',
        '    android:process=":source_browser_fetch"',
        '    android:configChanges="orientation|screenSize|smallestScreenSize|screenLayout|keyboardHidden|uiMode"',
        '    android:theme="@style/Theme.hghubx" />',
      ],
    ];
    const existingFetchActivity = matches(
      updatedManifest,
      /<activity\b[^>]*\sandroid:name\s*=\s*["'](?:\.|com\.hghubx\.app\.)SourceBrowserFetchActivity["'][^>]*\/?>/g,
    );
    if (existingFetchActivity.length === 0) {
      const closing = matches(updatedManifest, /<\/application\s*>/g);
      if (closing.length !== 1) fail(manifestPath, "无法定位 Android 应用结束标签");
      const at = closing[0].index;
      updatedManifest = updatedManifest.slice(0, at) + "    " +
        sourceBrowserFetchActivity.join("\n        ") + "\n    " + updatedManifest.slice(at);
    } else if (existingFetchActivity.length === 1 &&
        legacyFetchActivities.some((legacy) =>
          existingFetchActivity[0][0].replace(/\s+/g, " ") === legacy.join(" ").replace(/\s+/g, " ")
        )) {
      const at = existingFetchActivity[0].index;
      updatedManifest = updatedManifest.slice(0, at) +
        sourceBrowserFetchActivity.join("\n        ") +
        updatedManifest.slice(at + existingFetchActivity[0][0].length);
    } else if (existingFetchActivity.length !== 1 ||
        existingFetchActivity[0][0].replace(/\s+/g, " ") !== sourceBrowserFetchActivity.join(" ").replace(/\s+/g, " ")) {
      fail(manifestPath, "Android 独立源站取页交互 Activity 声明与预期范围不一致");
    }

    // Route external JSON file VIEW/SEND and hghubx://import intents through a lightweight
    // transparent trampoline Activity so startActivityForResult callers (e.g. Telegram) never
    // instantiate a second WebView-less MainActivity inside the caller's task.
    const mainActivityBlocks = matches(
      updatedManifest,
      /(<activity\b[^>]*\sandroid:name\s*=\s*["'](?:\.|com\.hghubx\.app\.)MainActivity["'][^>]*>)([\s\S]*?)(<\/activity\s*>)/g,
    );
    if (mainActivityBlocks.length !== 1) fail(manifestPath, "无法定位 Android MainActivity 完整声明");
    const mainBlock = mainActivityBlocks[0];
    const cleanedMainBody = mainBlock[2].replace(
      /\s*<intent-filter\b[^>]*>[\s\S]*?<\/intent-filter\s*>/g,
      (filterXml) => (
        /android:scheme\s*=\s*["']hghubx["']/.test(filterXml) ||
        /android:mimeType\s*=\s*["'](?:application\/json|text\/json|application\/\*?\+json)["']/.test(filterXml)
          ? ""
          : filterXml
      ),
    );
    if (cleanedMainBody !== mainBlock[2]) {
      updatedManifest =
        updatedManifest.slice(0, mainBlock.index) +
        mainBlock[1] + cleanedMainBody + mainBlock[3] +
        updatedManifest.slice(mainBlock.index + mainBlock[0].length);
    }

    const sourceImportProxyActivity = [
      '<activity',
      '    android:name=".SourceImportProxyActivity"',
      '    android:exported="true"',
      '    android:excludeFromRecents="true"',
      '    android:taskAffinity=""',
      '    android:theme="@android:style/Theme.Translucent.NoTitleBar"',
      '    android:configChanges="orientation|screenSize|smallestScreenSize|screenLayout|keyboardHidden|uiMode">',
      '    <intent-filter>',
      '        <action android:name="android.intent.action.VIEW" />',
      '        <category android:name="android.intent.category.DEFAULT" />',
      '        <category android:name="android.intent.category.BROWSABLE" />',
      '        <data android:scheme="hghubx" android:host="import" />',
      '    </intent-filter>',
      '    <intent-filter>',
      '        <action android:name="android.intent.action.VIEW" />',
      '        <category android:name="android.intent.category.DEFAULT" />',
      '        <data android:mimeType="application/json" />',
      '        <data android:mimeType="text/json" />',
      '        <data android:mimeType="application/*+json" />',
      '    </intent-filter>',
      '    <intent-filter>',
      '        <action android:name="android.intent.action.SEND" />',
      '        <category android:name="android.intent.category.DEFAULT" />',
      '        <data android:mimeType="application/json" />',
      '        <data android:mimeType="text/json" />',
      '        <data android:mimeType="application/*+json" />',
      '    </intent-filter>',
      '</activity>',
    ];
    const existingImportProxy = matches(
      updatedManifest,
      /<activity\b[^>]*\sandroid:name\s*=\s*["'](?:\.|com\.hghubx\.app\.)SourceImportProxyActivity["'][^>]*>[\s\S]*?<\/activity\s*>/g,
    );
    if (existingImportProxy.length === 0) {
      const closing = matches(updatedManifest, /<\/application\s*>/g);
      if (closing.length !== 1) fail(manifestPath, "无法定位 Android 应用结束标签");
      const at = closing[0].index;
      updatedManifest = updatedManifest.slice(0, at) + "    " +
        sourceImportProxyActivity.join("\n        ") + "\n    " + updatedManifest.slice(at);
    } else if (existingImportProxy.length !== 1 ||
        existingImportProxy[0][0].replace(/\s+/g, " ") !== sourceImportProxyActivity.join(" ").replace(/\s+/g, " ")) {
      fail(manifestPath, "Android 外部导入中转 Activity 声明与预期范围不一致");
    }

    // Standard Android only: enable native Picture-in-Picture and preserve WebView across PiP resizes.
    const mainActivities = matches(
      updatedManifest,
      /<activity\b[^>]*\sandroid:name\s*=\s*["'](?:\.|com\.hghubx\.app\.)MainActivity["'][^>]*>/g,
    );
    if (mainActivities.length !== 1) fail(manifestPath, "无法定位 Android MainActivity 声明");
    const actMatch = mainActivities[0];
    let nextActTag = actMatch[0];
    if (/\sandroid:supportsPictureInPicture\s*=\s*["'][^"']*["']/.test(nextActTag)) {
      nextActTag = nextActTag.replace(
        /(\sandroid:supportsPictureInPicture\s*=\s*)(["'])[^"']*\2/,
        '$1"true"',
      );
    } else {
      nextActTag = nextActTag.replace(/(\s*\/?>)$/, ' android:supportsPictureInPicture="true"$1');
    }
    const requiredConfigTokens = ["orientation", "screenSize", "smallestScreenSize", "screenLayout", "fontWeightAdjustment"];
    const cfgMatch = nextActTag.match(/(\sandroid:configChanges\s*=\s*)(["'])([^"']*)\2/);
    if (cfgMatch) {
      const tokens = cfgMatch[3].split("|").map((t) => t.trim()).filter(Boolean);
      const missing = requiredConfigTokens.filter((token) => !tokens.includes(token));
      if (missing.length > 0) {
        const merged = [...tokens, ...missing].join("|");
        nextActTag = nextActTag.replace(cfgMatch[0], `${cfgMatch[1]}"${merged}"`);
      }
    } else {
      nextActTag = nextActTag.replace(
        /(\s*\/?>)$/,
        ` android:configChanges="${requiredConfigTokens.join("|")}"$1`,
      );
    }
    if (nextActTag !== actMatch[0]) {
      updatedManifest =
        updatedManifest.slice(0, actMatch.index) +
        nextActTag +
        updatedManifest.slice(actMatch.index + actMatch[0].length);
    }
  }
  if (updatedManifest !== manifestRaw) {
    writeFileSync(manifestPath, updatedManifest);
    console.log("[splash] Android 已注册 hghubx://import 深链、相机与震动权限");
  }
}

// Ensure Android FileProvider exposes cacheDir/exports and filesDir/exports for direct log sharing.
const filePathsXml = join(res, "xml", "file_paths.xml");
if (existsSync(filePathsXml)) {
  const originalPaths = readFileSync(filePathsXml, "utf8");
  let updatedPaths = originalPaths;
  if (!updatedPaths.includes('name="hg_cache_exports"')) {
    updatedPaths = updatedPaths.replace(
      /<\/paths\s*>/,
      '    <cache-path name="hg_cache_exports" path="exports/" />\n    <files-path name="hg_files_exports" path="exports/" />\n    <external-cache-path name="hg_ext_cache_exports" path="exports/" />\n</paths>',
    );
  } else if (!updatedPaths.includes('name="hg_ext_cache_exports"')) {
    updatedPaths = updatedPaths.replace(
      /<\/paths\s*>/,
      '    <external-cache-path name="hg_ext_cache_exports" path="exports/" />\n</paths>',
    );
  }
  if (updatedPaths !== originalPaths) {
    writeFileSync(filePathsXml, updatedPaths);
    console.log("[splash] Android FileProvider 已放行 exports/ 日志分享目录");
  }
}

// Standard edition (com.hghubx.app): keep edge-to-edge video while exposing
// native system-bar, cutout and keyboard insets as CSS variables, plus hghubx:// deep links.
// Old WebViews (e.g. Chromium 66 car headunits) lack CSS env(safe-area-inset-*)
// and report zero cutout despite persistent status/dock bars (#138).
if (standardAndroid) {
  const templateActivity = `package com.hghubx.app
import android.os.Bundle
import androidx.activity.enableEdgeToEdge
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}`;
  const patchedActivity = `package com.hghubx.app

import android.Manifest
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.OrientationEventListener
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import java.io.File
import java.lang.ref.WeakReference
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import org.json.JSONObject
import kotlin.math.roundToInt

class HgUpdateFileProvider : FileProvider()

class MainActivity : TauriActivity() {
  companion object {
    const val EXTRA_FORWARDED_DEEP_LINK = "com.hghubx.app.forwardedDeepLink"
    private val activeLock = Any()
    private var primaryRef: WeakReference<MainActivity>? = null
    private val hapticExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "hghubx-haptic").apply { isDaemon = true }
    }

    fun activeInstance(): MainActivity? = synchronized(activeLock) {
      primaryRef?.get()?.takeUnless { it.isFinishing || it.isDestroyed }
    }

    fun dispatchSourceFileEvent() {
      val activity = activeInstance() ?: return
      activity.runOnUiThread {
        if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
        val wv = activity.currentWebView() ?: return@runOnUiThread
        try {
          wv.evaluateJavascript("window.dispatchEvent(new Event('hg:source-file'));", null)
        } catch (_: Throwable) {}
      }
    }
  }

  private var isDuplicateInstance = false
  private var barsStyle = ""
  private var imeBottom = 0
  private var lastLayoutImeBottom = -1
  private var lastLayoutWebViewHeight = -1
  private var pendingImeLayoutCheck = false
  private val webViewScreenPos = IntArray(2)
  private var hookedWebView: WebView? = null
  private var insetsRetriesScheduledFor: WebView? = null
  private var insetsAppliedFor: WebView? = null
  private val insetsRetryRunnables = ArrayList<Runnable>(3)
  private var lastPushedInsetsScript = ""
  private var lastPushedInsetsWebView: WebView? = null
  private var lastPushedBoldTextValue = ""
  private var lastPushedBoldTextWebView: WebView? = null
  private val deepLinkLock = Any()
  @Volatile private var pendingDeepLink: String? = null
  private var deepLinkGen = 0L
  private var deepLinkDeliveredGen = 0L
  private var deepLinkDeliveredWebView: WebView? = null
  private var backWebView: WebView? = null
  private var backRequest = 0L
  private var pendingUpdateInstall = false
  @Volatile private var lastUpdateInstallDiag = ""
  @Volatile private var lastSystemBarDark = true
  @Volatile private var orientationToken = 0L
  @Volatile private var portraitWaitPending = false
  private var portraitWaiter: OrientationEventListener? = null
  private var portraitTimeoutRunnable: Runnable? = null
  @Volatile private var backgroundPlayActive = false
  @Volatile private var inNativePip = false
  private var pipNotifiedActive = false
  private var pipExitedAwaitingResume = false
  private var webViewKeptResumedForPip = false
  private var webViewKeptResumedForBrowserFetch = false
  private var webViewTimersPaused = false
  private val mainHandler = Handler(Looper.getMainLooper())
  private var bgResumeToken = 0
  private val mediaDispatcherToken = Any()
  private lateinit var pipHelper: PictureInPictureHelper
  private lateinit var browserFetchClient: BrowserFetchClient

  private fun currentWebView(): WebView? {
    return (backWebView?.takeIf { it.isAttachedToWindow }
      ?: findWebView(window.decorView)).also { if (it != null) backWebView = it }
  }

  private fun wakeMainWebView(wv: WebView?) {
    if (wv == null) return
    if (webViewTimersPaused) {
      webViewTimersPaused = false
      try { wv.resumeTimers() } catch (_: Throwable) {}
    }
    try { wv.onResume() } catch (_: Throwable) {}
  }

  // PiP seamless-resize can leave the WebView page scale drifted (whole UI
  // enlarged, right edge clipped, pinch still active) with no reset path.
  // The viewport meta forbids user scaling; this is the native backstop on
  // PiP exit so any residual scale is cleared before the UI is usable again.
  private fun resetWebViewPageScale(wv: WebView?) {
    if (wv == null) return
    // Reset initial scale and zoom back to 1x before locking zoom support,
    // since WebView can reject zoomOut() once setSupportZoom(false) is set.
    try { wv.setInitialScale(0) } catch (_: Throwable) {}
    try {
      var guard = 0
      while (guard < 10 && wv.zoomOut()) { guard++ }
    } catch (_: Throwable) {}
    try {
      wv.settings.setSupportZoom(false)
      wv.settings.builtInZoomControls = false
      wv.settings.displayZoomControls = false
    } catch (_: Throwable) {}
    try { wv.requestLayout() } catch (_: Throwable) {}
  }

  private fun suspendMainWebView(wv: WebView?, pauseTimers: Boolean) {
    if (wv == null) return
    try { wv.onPause() } catch (_: Throwable) {}
    if (pauseTimers && !webViewTimersPaused) {
      webViewTimersPaused = true
      try { wv.pauseTimers() } catch (_: Throwable) {}
    }
  }

  private fun moveToBackgroundOrPip() {
    if (isFinishing || isDestroyed) return
    val enteredPip = ::pipHelper.isInitialized &&
      pipHelper.shouldAutoEnterPip() &&
      pipHelper.enterPipNow(this, currentWebView())
    if (!enteredPip) {
      moveTaskToBack(true)
    }
  }

  private fun scheduleBackgroundResume() {
    val token = ++bgResumeToken
    val startedAt = SystemClock.elapsedRealtime()
    for (delay in longArrayOf(80L, 260L, 800L, 1800L)) {
      mainHandler.postDelayed({
        if (token != bgResumeToken || isFinishing || isDestroyed) return@postDelayed
        val inPip = inNativePip || (::pipHelper.isInitialized && pipHelper.isInPipMode(this))
        if (!backgroundPlayActive || inPip || lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
          return@postDelayed
        }
        // Never replay stale callbacks after deep sleep or compete with calls/other media.
        if (SystemClock.elapsedRealtime() - startedAt > 2500L) return@postDelayed
        val audio = getSystemService(Context.AUDIO_SERVICE) as? android.media.AudioManager ?: return@postDelayed
        if (audio.mode != android.media.AudioManager.MODE_NORMAL || audio.isMusicActive) return@postDelayed
        dispatchMediaAction("bg_resume", null, null)
      }, delay)
    }
  }

  private fun dispatchMediaAction(action: String, positionMs: Long?, deltaMs: Long?) {
    runOnUiThread {
      if (isFinishing || isDestroyed) return@runOnUiThread
      if (action == "screen_off") {
        if (backgroundPlayActive && !inNativePip && !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
          scheduleBackgroundResume()
        }
        return@runOnUiThread
      }
      if (action == "pause" || action == "stop" || action == "toggle") ++bgResumeToken
      val wv = currentWebView() ?: return@runOnUiThread
      val inPip = inNativePip || (::pipHelper.isInitialized && pipHelper.isInPipMode(this))
      if ((backgroundPlayActive || inPip || action == "play" || action == "toggle") &&
          !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
        wakeMainWebView(wv)
      }
      val detail = JSONObject().put("action", action)
      if (positionMs != null) detail.put("positionMs", positionMs)
      if (deltaMs != null) detail.put("deltaMs", deltaMs)
      val script = "window.dispatchEvent(new CustomEvent('hg:media-action',{detail:" + detail.toString() + "}));"
      try {
        wv.evaluateJavascript(script, null)
      } catch (_: Throwable) {}
    }
  }

  private fun dispatchPipEvent(active: Boolean, dismissed: Boolean) {
    runOnUiThread {
      if (isFinishing || isDestroyed) return@runOnUiThread
      val wv = currentWebView()
      if (wv == null) {
        if (!active && !inNativePip) {
          webViewKeptResumedForPip = false
        }
        return@runOnUiThread
      }
      if (active) {
        webViewKeptResumedForPip = true
        wakeMainWebView(wv)
      } else if (!inNativePip && (backgroundPlayActive || !dismissed)) {
        webViewKeptResumedForPip = false
      }
      val detail = JSONObject().put("active", active).put("dismissed", dismissed)
      val script = "(function(){window.__HG_NATIVE_PIP__=" + (if (active) "true" else "false") +
        ";window.dispatchEvent(new CustomEvent('hg:native-pip',{detail:" + detail.toString() + "}));})();"
      try {
        wv.evaluateJavascript(script) {
          if (!active && !inNativePip) {
            webViewKeptResumedForPip = false
            if (dismissed && !backgroundPlayActive && !isFinishing && !isDestroyed &&
                !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
              suspendMainWebView(wv, pauseTimers = !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
            }
          }
        }
      } catch (_: Throwable) {
        if (!active && !inNativePip) {
          webViewKeptResumedForPip = false
          if (dismissed && !backgroundPlayActive && !isFinishing && !isDestroyed &&
              !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            suspendMainWebView(wv, pauseTimers = !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
          }
        }
      }
    }
  }

  private fun stopPortraitWaiter() {
    portraitTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
    portraitTimeoutRunnable = null
    portraitWaiter?.disable()
    portraitWaiter = null
  }

  private fun isUprightPortrait(orientation: Int): Boolean {
    return orientation != OrientationEventListener.ORIENTATION_UNKNOWN &&
      (orientation <= 35 || orientation >= 325)
  }

  private val activityBackCallback = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      val request = ++backRequest
      val webView = (backWebView?.takeIf { it.isAttachedToWindow }
        ?: findWebView(window.decorView)).also { backWebView = it }
      val insetsView = webView ?: window.decorView
      val ime = WindowInsetsCompat.Type.ime()
      val insets = ViewCompat.getRootWindowInsets(insetsView)
      if (insets?.isVisible(ime) == true || (insets == null && imeBottom > 0)) {
        WindowCompat.getInsetsController(window, insetsView).hide(ime)
        return
      }

      fun backgroundIfCurrent() {
        if (request == backRequest && webView === backWebView && !isFinishing && !isDestroyed &&
            lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && hasWindowFocus()) {
          moveToBackgroundOrPip()
        }
      }

      if (webView == null) {
        if (!isTaskRoot) {
          finish()
        } else {
          backgroundIfCurrent()
        }
        return
      }
      // One dispatcher callback wins. Never call the Tauri callback as well.
      val script = "window.dispatchEvent(new Event('hg:android-back',{cancelable:true})) === false"
      webView.evaluateJavascript(script) { consumed ->
        if (consumed != "true") backgroundIfCurrent()
      }
    }
  }

  private inner class CacheBridge(private val webView: WebView) {
    @JavascriptInterface
    fun clearWebCache(): Long {
      return try {
        webView.post {
          try {
            webView.clearCache(true)
          } catch (_: Throwable) {}
        }
        0L
      } catch (_: Throwable) {
        -1L
      }
    }
  }

  private class HapticBridge(private val context: Context) {
    private val pendingPulse = AtomicLong(0L)
    @Volatile private var initialized = false
    private var cachedVibrator: Vibrator? = null
    private var cachedHasVibrator = false
    private var cachedHasAmplitude = false

    @Suppress("DEPRECATION")
    private fun ensureVibrator() {
      if (initialized) return
      try {
        val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          val vm = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
          vm?.defaultVibrator
        } else {
          context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        val hasVib = vibrator?.hasVibrator() == true
        val hasAmp = hasVib && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && vibrator!!.hasAmplitudeControl()
        cachedVibrator = if (hasVib) vibrator else null
        cachedHasVibrator = hasVib
        cachedHasAmplitude = hasAmp
      } catch (_: Throwable) {
        cachedVibrator = null
        cachedHasVibrator = false
        cachedHasAmplitude = false
      } finally {
        initialized = true
      }
    }

    @Suppress("DEPRECATION")
    private val dispatchTask = Runnable {
      val packed = pendingPulse.getAndSet(0L)
      if (packed == 0L) return@Runnable
      try {
        ensureVibrator()
        val vibrator = cachedVibrator ?: return@Runnable
        if (!cachedHasVibrator) return@Runnable
        val ms = (packed ushr 16).coerceIn(1L, 80L)
        val amp = (packed and 0xFFFFL).toInt().coerceIn(1, 255)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          val effAmp = if (cachedHasAmplitude) amp else VibrationEffect.DEFAULT_AMPLITUDE
          vibrator.vibrate(VibrationEffect.createOneShot(ms, effAmp))
        } else {
          vibrator.vibrate(ms)
        }
      } catch (_: Throwable) {}
    }

    @JavascriptInterface
    fun vibrate(durationMs: Int, amplitude: Int) {
      try {
        val ms = durationMs.coerceIn(1, 80)
        val amp = amplitude.coerceIn(1, 255)
        val packed = (ms.toLong() shl 16) or amp.toLong()
        if (pendingPulse.getAndSet(packed) == 0L) {
          hapticExecutor.execute(dispatchTask)
        }
      } catch (_: Throwable) {}
    }
  }

  private fun recordUpdateInstall(outcome: String, reason: String): String {
    lastUpdateInstallDiag = JSONObject()
      .put("outcome", outcome)
      .put("reason", reason)
      .put("sdk", Build.VERSION.SDK_INT)
      .toString()
    return outcome
  }

  @Suppress("DEPRECATION")
  private fun packageSigners(info: PackageInfo): Set<String> {
    val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val signingInfo = info.signingInfo
      val modern = if (signingInfo != null) {
        signingInfo.apkContentsSigners?.takeIf { it.isNotEmpty() }
          ?: signingInfo.signingCertificateHistory?.takeIf { it.isNotEmpty() }
      } else {
        null
      }
      modern ?: info.signatures
    } else {
      info.signatures
    }
    return signatures.orEmpty().map { it.toCharsString() }.toSet()
  }

  @Suppress("DEPRECATION")
  private fun updatePackageStatus(file: File): Pair<String, String>? {
    if (!file.exists()) return "missing" to "file_missing"
    if (packageName != "com.hghubx.app" || !file.isFile || file.canonicalFile != file ||
        file.length() !in 4L..(512L * 1024L * 1024L)) return "invalid_package" to "file_invalid"
    // Android 9-10 (API 28-29) AOSP getPackageArchiveInfo() only collects certificates when
    // GET_SIGNATURES is set, leaving signingInfo null if only GET_SIGNING_CERTIFICATES is passed.
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
    } else {
      PackageManager.GET_SIGNATURES
    }
    var archive = packageManager.getPackageArchiveInfo(file.path, flags)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
        (archive == null || packageSigners(archive).isEmpty())) {
      val legacyArchive = packageManager.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNATURES)
      if (legacyArchive != null && (archive == null || packageSigners(legacyArchive).isNotEmpty())) {
        archive = legacyArchive
      }
    }
    if (archive == null) return "invalid_package" to "archive_null"
    if (archive.packageName != packageName) return "invalid_package" to "pkg_mismatch"
    val installed = packageManager.getPackageInfo(packageName, flags)
    val archiveVersion = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) archive.longVersionCode else archive.versionCode.toLong()
    val installedVersion = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) installed.longVersionCode else installed.versionCode.toLong()
    if (archiveVersion <= installedVersion) return "invalid_package" to "version_not_newer"
    val signers = packageSigners(installed)
    if (signers.isEmpty()) return "invalid_package" to "installed_signers_empty"
    val archiveSigners = packageSigners(archive)
    if (archiveSigners.isEmpty()) return "invalid_package" to "archive_signers_empty"
    if (archiveSigners != signers) return "invalid_package" to "signer_mismatch"
    return null
  }

  private fun cachedUpdateFile(): File? {
    val canonicalDir = File(cacheDir.canonicalFile, "updates").canonicalFile
    if (!canonicalDir.isDirectory) return null
    val candidates = canonicalDir.listFiles { entry ->
      entry.isFile &&
        entry.name.startsWith("hghubx-android-update") &&
        entry.name.endsWith(".apk")
    } ?: return null
    return candidates
      .map { it.canonicalFile }
      .filter { it.parentFile == canonicalDir && it.isFile }
      .sortedByDescending { it.lastModified() }
      .firstOrNull()
  }

  // Only a system installation UI receives a read grant for the private cached APK.
  @Suppress("DEPRECATION")
  private fun installUpdateOnUiThread(allowPermissionRequest: Boolean, deadline: Long): String {
    if (isFinishing || isDestroyed) return recordUpdateInstall("failed", "activity_unavailable")
    if (SystemClock.elapsedRealtime() >= deadline) return recordUpdateInstall("failed", "deadline_before_check")
    return try {
      val file = cachedUpdateFile() ?: return recordUpdateInstall("missing", "cache_empty")
      updatePackageStatus(file)?.let { (outcome, reason) -> return recordUpdateInstall(outcome, reason) }
      if (SystemClock.elapsedRealtime() >= deadline) return recordUpdateInstall("failed", "deadline_after_verify")
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
        if (!allowPermissionRequest) return recordUpdateInstall("failed", "permission_denied")
        if (!pendingUpdateInstall) {
          startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
          pendingUpdateInstall = true
        }
        return recordUpdateInstall("permission_requested", "permission_requested")
      }
      val uri = FileProvider.getUriForFile(this, "$packageName.hghubx_updates", file)
      val probeIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        clipData = ClipData.newRawUri(file.name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      val systemInstallers = packageManager.queryIntentActivities(
        probeIntent, PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY
      ).mapNotNull { it.activityInfo }.filter { info ->
        val perm = info.permission
        info.exported && (
          perm.isNullOrEmpty() ||
            ContextCompat.checkSelfPermission(this, perm) == PackageManager.PERMISSION_GRANTED
        )
      }
      if (systemInstallers.isEmpty()) {
        return recordUpdateInstall("failed", "no_system_installer")
      }
      var lastStartError: String? = null
      for (installer in systemInstallers) {
        val launchIntent = Intent(probeIntent).apply {
          setClassName(installer.packageName, installer.name)
        }
        try {
          grantUriPermission(installer.packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: SecurityException) {}
        try {
          startActivity(launchIntent)
          return recordUpdateInstall("launched", "ok")
        } catch (err: Exception) {
          lastStartError = err.javaClass.simpleName
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
              revokeUriPermission(installer.packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            } catch (_: Throwable) {}
          }
        }
      }
      recordUpdateInstall("failed", "start_" + (lastStartError ?: "unknown"))
    } catch (err: Exception) {
      recordUpdateInstall("failed", "exception_" + err.javaClass.simpleName)
    }
  }

  private inner class AppBridge {
    @JavascriptInterface
    fun installCachedUpdate(): String {
      val deadline = SystemClock.elapsedRealtime() + 6000L
      if (Looper.myLooper() == Looper.getMainLooper()) return installUpdateOnUiThread(true, deadline)
      val task = FutureTask<String> { installUpdateOnUiThread(true, deadline) }
      return try {
        runOnUiThread(task)
        task.get(6000L, TimeUnit.MILLISECONDS)
      } catch (err: Exception) {
        task.cancel(false)
        recordUpdateInstall("failed", "bridge_" + err.javaClass.simpleName)
      }
    }

    @JavascriptInterface
    fun lastUpdateInstallDiag(): String = lastUpdateInstallDiag

    @JavascriptInterface
    fun getFontWeightAdjustment(): Int = currentFontWeightAdjustment()

    @JavascriptInterface
    fun moveToBackground(): Boolean {
      if (isFinishing || isDestroyed) return false
      runOnUiThread {
        try {
          if (!isFinishing && !isDestroyed) moveToBackgroundOrPip()
        } catch (_: Throwable) {}
      }
      return true
    }

    @JavascriptInterface
    fun shareFile(filePath: String, title: String): String {
      if (isFinishing || isDestroyed) return "err:activity_unavailable"
      return try {
        val file = File(filePath).canonicalFile
        val allowedRoots = listOfNotNull(cacheDir, filesDir, externalCacheDir).map { it.canonicalPath }
        if (!file.exists() || !file.isFile || allowedRoots.none { file.path.startsWith("$it/") }) {
          android.util.Log.e("HGhubXShare", "shareFile rejected path=$filePath canonical=\${file.path}")
          return "err:file_not_allowed"
        }
        val uri = FileProvider.getUriForFile(this@MainActivity, "\${packageName}.fileprovider", file)
        val send = Intent(Intent.ACTION_SEND).apply {
          type = "text/plain"
          putExtra(Intent.EXTRA_STREAM, uri)
          putExtra(Intent.EXTRA_SUBJECT, title)
          clipData = ClipData.newRawUri(title, uri)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(send, title).apply {
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        runOnUiThread {
          try {
            if (!isFinishing && !isDestroyed) startActivity(chooser)
          } catch (e: Throwable) {
            android.util.Log.e("HGhubXShare", "startActivity chooser failed", e)
          }
        }
        "ok"
      } catch (e: Throwable) {
        android.util.Log.e("HGhubXShare", "shareFile failed", e)
        "err:" + (e.message ?: e.javaClass.simpleName)
      }
    }

    @JavascriptInterface
    fun setOrientation(landscape: Boolean) {
      if (isFinishing || isDestroyed) return
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        if (landscape) {
          ++orientationToken
          portraitWaitPending = false
          stopPortraitWaiter()
          requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
          val token = ++orientationToken
          portraitWaitPending = true
          stopPortraitWaiter()
          requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
          val releasedAt = SystemClock.elapsedRealtime()
          var lastOrientation = OrientationEventListener.ORIENTATION_UNKNOWN
          fun releaseIfReady(): Boolean {
            if (token != orientationToken) {
              return true
            }
            if (isFinishing || isDestroyed) {
              portraitWaitPending = false
              stopPortraitWaiter()
              return true
            }
            if (SystemClock.elapsedRealtime() - releasedAt < 450L) {
              return false
            }
            if (lastOrientation != OrientationEventListener.ORIENTATION_UNKNOWN &&
                !isUprightPortrait(lastOrientation)) {
              return false
            }
            portraitWaitPending = false
            stopPortraitWaiter()
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            return true
          }
          val listener = object : OrientationEventListener(this@MainActivity) {
            override fun onOrientationChanged(orientation: Int) {
              if (token != orientationToken || isFinishing || isDestroyed) {
                disable()
                if (portraitWaiter === this) portraitWaiter = null
                return
              }
              lastOrientation = orientation
              if (orientation == OrientationEventListener.ORIENTATION_UNKNOWN || isUprightPortrait(orientation)) {
                releaseIfReady()
              }
            }
          }
          if (listener.canDetectOrientation()) {
            portraitWaiter = listener
            listener.enable()
            val timeout = Runnable {
              if (token == orientationToken && !isFinishing && !isDestroyed) {
                stopPortraitWaiter()
              }
            }
            portraitTimeoutRunnable = timeout
            mainHandler.postDelayed(timeout, 8000L)
            window.decorView.postDelayed({
              releaseIfReady()
            }, 450L)
          } else {
            window.decorView.postDelayed({
              if (token == orientationToken && !isFinishing && !isDestroyed) {
                portraitWaitPending = false
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
              }
            }, 450L)
          }
        }
      }
    }

    @JavascriptInterface
    fun setImmersive(enabled: Boolean) {
      if (isFinishing || isDestroyed) return
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (enabled) {
          controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
          controller.show(WindowInsetsCompat.Type.systemBars())
          DynamicColorBridge.applySystemBarTheme(window, lastSystemBarDark)
        }
        findViewById<View>(android.R.id.content)?.let { ViewCompat.requestApplyInsets(it) }
      }
    }

    @JavascriptInterface
    fun getDynamicColorPalette(): String {
      return DynamicColorBridge.readPaletteJson(this@MainActivity)
    }

    @JavascriptInterface
    fun setSystemBarTheme(dark: Boolean) {
      lastSystemBarDark = dark
      if (isFinishing || isDestroyed) return
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        DynamicColorBridge.applySystemBarTheme(window, dark)
      }
    }

    @JavascriptInterface
    fun updateMediaSession(payloadJson: String) {
      if (isFinishing || isDestroyed) return
      MediaPlaybackService.update(applicationContext, payloadJson)
    }

    @JavascriptInterface
    fun clearMediaSession() {
      backgroundPlayActive = false
      MediaPlaybackService.clear(applicationContext)
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        ++bgResumeToken
        val inPip = inNativePip || (::pipHelper.isInitialized && pipHelper.isInPipMode(this@MainActivity))
        if (!backgroundPlayActive && !inPip && !webViewKeptResumedForPip &&
            !webViewKeptResumedForBrowserFetch &&
            !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
          suspendMainWebView(
            currentWebView(),
            pauseTimers = !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED),
          )
        }
      }
    }

    @JavascriptInterface
    fun setBackgroundPlayActive(active: Boolean) {
      backgroundPlayActive = active
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        val inPip = inNativePip || (::pipHelper.isInitialized && pipHelper.isInPipMode(this@MainActivity))
        if (!backgroundPlayActive) {
          ++bgResumeToken
        }
        if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
          val wv = currentWebView()
          if (backgroundPlayActive) {
            wakeMainWebView(wv)
          } else if (!inPip && !webViewKeptResumedForPip && !webViewKeptResumedForBrowserFetch) {
            suspendMainWebView(
              wv,
              pauseTimers = !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED),
            )
          }
        }
      }
    }

    @JavascriptInterface
    fun isPipSupported(): Boolean {
      return ::pipHelper.isInitialized && pipHelper.isSupported(applicationContext)
    }

    @JavascriptInterface
    fun isInPipMode(): Boolean {
      return inNativePip || (::pipHelper.isInitialized && pipHelper.isInPipMode(this@MainActivity))
    }

    @JavascriptInterface
    fun updatePipState(payloadJson: String) {
      if (isFinishing || isDestroyed) return
      runOnUiThread {
        if (isFinishing || isDestroyed || !::pipHelper.isInitialized) return@runOnUiThread
        pipHelper.updateState(this@MainActivity, currentWebView(), payloadJson)
      }
    }

    @JavascriptInterface
    fun clearPipState() {
      if (isFinishing || isDestroyed) return
      runOnUiThread {
        if (isFinishing || isDestroyed || !::pipHelper.isInitialized) return@runOnUiThread
        pipHelper.clearState(this@MainActivity)
      }
    }

    @JavascriptInterface
    fun enterPictureInPicture(): Boolean {
      if (isFinishing || isDestroyed || !::pipHelper.isInitialized || !pipHelper.isSupported(applicationContext)) {
        return false
      }
      if (Looper.myLooper() == Looper.getMainLooper()) {
        return pipHelper.enterPipNow(this@MainActivity, currentWebView())
      }
      val task = FutureTask<Boolean> {
        if (isFinishing || isDestroyed) false
        else pipHelper.enterPipNow(this@MainActivity, currentWebView())
      }
      return try {
        runOnUiThread(task)
        task.get(2000L, TimeUnit.MILLISECONDS)
      } catch (_: Throwable) {
        task.cancel(false)
        false
      }
    }

    @JavascriptInterface
    fun requestNotificationPermission() {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
      if (isFinishing || isDestroyed) return
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        try {
          if (ContextCompat.checkSelfPermission(
              this@MainActivity,
              Manifest.permission.POST_NOTIFICATIONS,
            ) != PackageManager.PERMISSION_GRANTED
          ) {
            ActivityCompat.requestPermissions(
              this@MainActivity,
              arrayOf(Manifest.permission.POST_NOTIFICATIONS),
              9102,
            )
          }
        } catch (_: Throwable) {}
      }
    }

    @JavascriptInterface
    fun browserFetch(payloadJson: String): Boolean {
      if (isFinishing || isDestroyed || !::browserFetchClient.isInitialized) return false
      return browserFetchClient.browserFetch(payloadJson)
    }

    @JavascriptInterface
    fun clearBrowserFetch(sourceId: String) {
      if (isFinishing || isDestroyed || !::browserFetchClient.isInitialized) return
      browserFetchClient.clearBrowserFetch(sourceId)
    }

    @JavascriptInterface
    fun getLanInterfacesJson(): String {
      if (isFinishing || isDestroyed) return "[]"
      return LanNetworkBridge.getLanInterfacesJson(this@MainActivity)
    }

    @JavascriptInterface
    fun takeDeepLink(): String? {
      if (isFinishing || isDestroyed) return null
      return synchronized(deepLinkLock) {
        val link = pendingDeepLink ?: return@synchronized null
        pendingDeepLink = null
        ++deepLinkGen
        link
      }
    }
  }

  private fun attachWebViewBridges(webView: WebView) {
    if (hookedWebView === webView) return
    hookedWebView = webView
    try {
      webView.addJavascriptInterface(HapticBridge(applicationContext), "__HG_HAPTIC__")
      webView.addJavascriptInterface(CacheBridge(webView), "__HG_CACHE__")
      webView.addJavascriptInterface(AppBridge(), "__HG_ANDROID__")
      SourceFileImports.attach(webView)
      DynamicColorBridge.pushToWebView(this, webView, force = true)
      pushSystemBoldTextToWebView(webView, force = true)
    } catch (_: Throwable) {}
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true)
      } catch (_: Throwable) {}
    }
    cancelInsetsRetries(hookedWebView)
    backWebView = webView
    webViewTimersPaused = false
    try { webView.resumeTimers() } catch (_: Throwable) {}
    lastPushedInsetsScript = ""
    lastPushedInsetsWebView = null
    lastPushedBoldTextValue = ""
    lastPushedBoldTextWebView = null
    insetsRetriesScheduledFor = null
    insetsAppliedFor = null
    lastLayoutImeBottom = -1
    lastLayoutWebViewHeight = -1
    attachWebViewBridges(webView)
    if (SourceFileImports.hasPending()) {
      dispatchSourceFileEvent()
    }
    if (pendingDeepLink != null) {
      deliverDeepLinkToWebView(webView)
    }
  }

  private fun findWebView(view: View?): WebView? {
    if (view is WebView) return view
    if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        findWebView(view.getChildAt(i))?.let { return it }
      }
    }
    return null
  }

  private fun extractDeepLink(intent: Intent?): String? {
    if (intent == null || (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return null
    val forwarded = intent.getStringExtra(EXTRA_FORWARDED_DEEP_LINK)?.trim()
    if (!forwarded.isNullOrEmpty()) {
      intent.removeExtra(EXTRA_FORWARDED_DEEP_LINK)
      if (forwarded.startsWith("hghubx://", ignoreCase = true)) return forwarded
    }
    val raw = intent.dataString?.trim() ?: return null
    return raw.takeIf { it.startsWith("hghubx://", ignoreCase = true) }
  }

  private fun captureDeepLink(intent: Intent?) {
    val raw = extractDeepLink(intent) ?: return
    synchronized(deepLinkLock) {
      ++deepLinkGen
      pendingDeepLink = raw
    }
    findViewById<View>(android.R.id.content)?.let { deliverDeepLink(it) }
  }

  private fun markDeepLinkHandled(gen: Long, link: String) {
    synchronized(deepLinkLock) {
      if (deepLinkGen == gen && pendingDeepLink == link) {
        pendingDeepLink = null
        ++deepLinkGen
      }
    }
  }

  private fun deliverDeepLink(content: View) {
    val wv = currentWebView() ?: findWebView(content) ?: return
    deliverDeepLinkToWebView(wv)
  }

  private fun deliverDeepLinkToWebView(wv: WebView) {
    val payload = synchronized(deepLinkLock) {
      val current = pendingDeepLink ?: return@synchronized null
      // Deduplicate per (deepLinkGen, webView) while keeping pendingDeepLink intact so
      // slow cold starts can still pull via AppBridge.takeDeepLink() without layout/inset
      // passes re-triggering JS evaluation bursts.
      if (deepLinkDeliveredGen == deepLinkGen && deepLinkDeliveredWebView === wv) return@synchronized null
      deepLinkDeliveredGen = deepLinkGen
      deepLinkDeliveredWebView = wv
      current to deepLinkGen
    } ?: return
    val (link, gen) = payload
    val quoted = JSONObject.quote(link)
    val js = "(function(){if(window.__HG_DEEP_LINK_HANDLED__===" + quoted + ")return true;" +
      "window.__HG_DEEP_LINK__=" + quoted +
      ";window.dispatchEvent(new CustomEvent('hg:deep-link',{detail:" + quoted + "}));" +
      "return window.__HG_DEEP_LINK_HANDLED__===" + quoted + ";})();"
    val evaluate = Runnable {
      if (isFinishing || isDestroyed) return@Runnable
      val stillCurrent = synchronized(deepLinkLock) { deepLinkGen == gen && pendingDeepLink == link }
      if (!stillCurrent) return@Runnable
      try {
        wv.evaluateJavascript(js) { handled ->
          if (handled == "true") {
            markDeepLinkHandled(gen, link)
          }
        }
      } catch (_: Throwable) {}
    }
    wv.post(evaluate)
    for (delay in longArrayOf(350L, 1200L)) {
      wv.postDelayed(evaluate, delay)
    }
  }

  private fun captureSourceFile(intent: Intent?) {
    SourceFileImports.capture(applicationContext, intent) {
      dispatchSourceFileEvent()
    }
  }

  private fun bringPrimaryToFront(deepLink: String?) {
    val flags = Intent.FLAG_ACTIVITY_NEW_TASK or
      Intent.FLAG_ACTIVITY_SINGLE_TOP or
      Intent.FLAG_ACTIVITY_CLEAR_TOP or
      Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
    val target = Intent(this, MainActivity::class.java).apply {
      action = Intent.ACTION_MAIN
      addCategory(Intent.CATEGORY_LAUNCHER)
      addFlags(flags)
      if (deepLink != null) {
        putExtra(EXTRA_FORWARDED_DEEP_LINK, deepLink)
      }
    }
    try {
      startActivity(target)
    } catch (_: Throwable) {
      try {
        startActivity(
          Intent(this, MainActivity::class.java).apply {
            addFlags(flags)
            if (deepLink != null) {
              putExtra(EXTRA_FORWARDED_DEEP_LINK, deepLink)
            }
          },
        )
      } catch (_: Throwable) {}
    }
  }

  private fun keyboardOverlap(webView: WebView): Int {
    if (imeBottom == 0 || webView.height == 0) return 0
    val keyboardTop = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      windowManager.currentWindowMetrics.bounds.bottom - imeBottom
    } else {
      Rect().also { webView.getWindowVisibleDisplayFrame(it) }.bottom
    }
    // Count only the part still covered if Android already resized the WebView.
    webView.getLocationOnScreen(webViewScreenPos)
    val overlap = (webViewScreenPos[1] + webView.height - keyboardTop).coerceIn(0, webView.height)
    return (overlap / webView.resources.displayMetrics.density.coerceAtLeast(1f)).roundToInt()
  }

  private fun cancelInsetsRetries(wv: WebView?) {
    if (insetsRetryRunnables.isEmpty()) return
    for (r in insetsRetryRunnables) {
      wv?.removeCallbacks(r)
      mainHandler.removeCallbacks(r)
    }
    insetsRetryRunnables.clear()
  }

  private val imeLayoutCheckRunnable = Runnable {
    pendingImeLayoutCheck = false
    if (isFinishing || isDestroyed) return@Runnable
    val content = findViewById<View>(android.R.id.content) ?: return@Runnable
    val wv = currentWebView() ?: findWebView(content)
    val curH = wv?.height ?: -1
    if ((insetsAppliedFor == null && insetsRetriesScheduledFor == null) ||
        imeBottom != lastLayoutImeBottom ||
        curH != lastLayoutWebViewHeight) {
      pushInsets(content)
    }
  }

  private fun pushDynamicColor(content: View) {
    val wv = (backWebView?.takeIf { it.isAttachedToWindow } ?: findWebView(content)) ?: return
    DynamicColorBridge.pushToWebView(this, wv)
  }

  private fun currentFontWeightAdjustment(config: Configuration = resources.configuration): Int {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return -1
    val adj = config.fontWeightAdjustment
    return if (adj == Configuration.FONT_WEIGHT_ADJUSTMENT_UNDEFINED) 0 else adj.coerceIn(0, 500)
  }

  private fun pushSystemBoldTextToWebView(
    wv: WebView,
    config: Configuration = resources.configuration,
    force: Boolean = false,
  ) {
    val adj = currentFontWeightAdjustment(config)
    val valueJs = if (adj < 0) "null" else if (adj > 0) "true" else "false"
    if (!force && wv === lastPushedBoldTextWebView && valueJs == lastPushedBoldTextValue) return
    lastPushedBoldTextWebView = wv
    lastPushedBoldTextValue = valueJs
    val script = "(function(){window.__HG_SYSTEM_BOLD_TEXT__=" + valueJs +
      ";window.dispatchEvent(new CustomEvent('hg:system-bold-text',{detail:" + valueJs + "}));})();"
    try {
      wv.evaluateJavascript(script, null)
    } catch (_: Throwable) {}
  }

  private fun pushSystemBoldText(
    content: View,
    config: Configuration = resources.configuration,
    force: Boolean = false,
  ) {
    val wv = (backWebView?.takeIf { it.isAttachedToWindow } ?: findWebView(content)) ?: return
    pushSystemBoldTextToWebView(wv, config, force)
  }

  private fun pushInsets(content: View, force: Boolean = false) {
    if (barsStyle.isEmpty()) return
    val wv = currentWebView() ?: findWebView(content) ?: return
    lastLayoutImeBottom = imeBottom
    lastLayoutWebViewHeight = wv.height
    attachWebViewBridges(wv)
    val keyboard = keyboardOverlap(wv)
    val keyboardStyle = if (keyboard > 0) "p('--native-ime-overlap','\${keyboard}px');"
      else "if(s.getPropertyValue('--native-ime-overlap'))s.removeProperty('--native-ime-overlap');"
    val script = "(function(){var s=document.documentElement&&document.documentElement.style;if(!s)return 0;" +
      "function p(k,v){if(s.getPropertyValue(k)!==v)s.setProperty(k,v);}" +
      barsStyle + keyboardStyle + "return document.getElementById('root')?1:0;})();"
    if (force || wv !== lastPushedInsetsWebView || script != lastPushedInsetsScript) {
      lastPushedInsetsWebView = wv
      lastPushedInsetsScript = script
      wv.evaluateJavascript(script) { result ->
        if (result == "1" && hookedWebView === wv) {
          insetsAppliedFor = wv
          cancelInsetsRetries(wv)
        }
      }
    }
    if (pendingDeepLink != null) {
      deliverDeepLink(content)
    }
    if (insetsRetriesScheduledFor !== wv && insetsAppliedFor !== wv) {
      cancelInsetsRetries(insetsRetriesScheduledFor)
      insetsRetriesScheduledFor = wv
      for (delay in longArrayOf(150L, 600L, 1500L)) {
        val retry = Runnable {
          if (isFinishing || isDestroyed || hookedWebView !== wv || insetsAppliedFor === wv) return@Runnable
          pushInsets(content, force = true)
        }
        insetsRetryRunnables.add(retry)
        wv.postDelayed(retry, delay)
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (isDuplicateInstance) return
    setIntent(intent)
    captureDeepLink(intent)
    captureSourceFile(intent)
  }

  override fun onRestart() {
    super.onRestart()
    if (isDuplicateInstance && !isFinishing && !isDestroyed) {
      finish()
    }
  }

  override fun onUserLeaveHint() {
    super.onUserLeaveHint()
    if (isDuplicateInstance) return
    if (::pipHelper.isInitialized) {
      pipHelper.onUserLeaveHint(this, currentWebView())
    }
  }

  override fun onPictureInPictureModeChanged(
    isInPictureInPictureMode: Boolean,
    newConfig: Configuration,
  ) {
    super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    if (isDuplicateInstance) return
    inNativePip = isInPictureInPictureMode
    if (isInPictureInPictureMode) {
      pipNotifiedActive = true
      pipExitedAwaitingResume = false
      webViewKeptResumedForPip = true
      wakeMainWebView(currentWebView())
      dispatchPipEvent(active = true, dismissed = false)
    } else if (pipNotifiedActive) {
      pipNotifiedActive = false
      val dismissed = !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
      pipExitedAwaitingResume = !dismissed
      resetWebViewPageScale(currentWebView())
      dispatchPipEvent(active = false, dismissed = dismissed)
    }
  }

  override fun onStart() {
    super.onStart()
    if (isDuplicateInstance) return
    val wv = currentWebView()
    if (::browserFetchClient.isInitialized && browserFetchClient.isInteractiveVisible() &&
        !isFinishing && !isDestroyed) {
      webViewKeptResumedForBrowserFetch = true
      wakeMainWebView(wv)
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInMultiWindowMode &&
        webViewTimersPaused && wv != null) {
      wakeMainWebView(wv)
    }
  }

  override fun onResume() {
    super.onResume()
    if (isDuplicateInstance) return
    ++bgResumeToken
    if (webViewTimersPaused) {
      wakeMainWebView(currentWebView())
    }
    if (::browserFetchClient.isInitialized) {
      browserFetchClient.onHostResumed()
    }
    findViewById<View>(android.R.id.content)?.let {
      pushDynamicColor(it)
      pushSystemBoldText(it)
    }
    webViewKeptResumedForPip = false
    webViewKeptResumedForBrowserFetch = false
    if (pipExitedAwaitingResume) {
      pipExitedAwaitingResume = false
      resetWebViewPageScale(currentWebView())
    }
    if (inNativePip && ::pipHelper.isInitialized && !pipHelper.isInPipMode(this)) {
      inNativePip = false
      if (pipNotifiedActive) {
        pipNotifiedActive = false
        resetWebViewPageScale(currentWebView())
        dispatchPipEvent(active = false, dismissed = false)
      }
    }
    if (!pendingUpdateInstall) return
    pendingUpdateInstall = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && packageManager.canRequestPackageInstalls()) {
      installUpdateOnUiThread(false, SystemClock.elapsedRealtime() + 6000L)
    }
  }

  override fun onPause() {
    if (isDuplicateInstance) {
      super.onPause()
      return
    }
    // Ignore an unconsumed result from before leaving this foreground session.
    ++backRequest
    super.onPause()
    // WryActivity.onPause() calls mWebView.onPause(), which suspends WebView media playback.
    // Keep WebView resumed while in native PiP, while auto-PiP is armed for a gesture/home
    // transition (so <video> does not pause and flip setAutoEnterEnabled(false) mid-swipe;
    // onStop() pauses WebView if the activity leaves without entering PiP), while the translucent
    // browser verification modal is visible above MainActivity, or when opt-in background
    // playback is active.
    val inPip = inNativePip || (::pipHelper.isInitialized && pipHelper.isInPipMode(this))
    val keepForAutoPip = !inPip && ::pipHelper.isInitialized && pipHelper.shouldAutoEnterPip()
    val keepForBrowserFetch = ::browserFetchClient.isInitialized && browserFetchClient.isInteractiveVisible()
    if ((inPip || keepForAutoPip || backgroundPlayActive || keepForBrowserFetch) && !isFinishing && !isDestroyed) {
      if (inPip || keepForAutoPip) webViewKeptResumedForPip = true
      if (keepForBrowserFetch) webViewKeptResumedForBrowserFetch = true
      wakeMainWebView(currentWebView())
      if (!inPip && !keepForAutoPip && !keepForBrowserFetch && backgroundPlayActive) {
        scheduleBackgroundResume()
      }
    }
  }

  override fun onStop() {
    if (isDuplicateInstance) {
      super.onStop()
      return
    }
    if (portraitWaitPending || portraitWaiter != null) {
      ++orientationToken
      portraitWaitPending = false
      stopPortraitWaiter()
      if (!isFinishing && !isDestroyed) {
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
      }
    }
    DynamicColorBridge.invalidateCache()
    if (::browserFetchClient.isInitialized) {
      browserFetchClient.pauseIdleSessions()
    }
    webViewKeptResumedForBrowserFetch = false
    var awaitingPipDismiss = false
    if (inNativePip || pipNotifiedActive || pipExitedAwaitingResume) {
      inNativePip = false
      pipNotifiedActive = false
      pipExitedAwaitingResume = false
      if (backgroundPlayActive) {
        webViewKeptResumedForPip = false
      } else {
        awaitingPipDismiss = true
      }
      dispatchPipEvent(active = false, dismissed = true)
    } else if (webViewKeptResumedForPip) {
      webViewKeptResumedForPip = false
    }
    if (!awaitingPipDismiss && !backgroundPlayActive && !inNativePip && !webViewKeptResumedForPip &&
        !isFinishing && !isDestroyed) {
      suspendMainWebView(currentWebView(), pauseTimers = true)
    }
    super.onStop()
    if (backgroundPlayActive && !inNativePip && !isFinishing && !isDestroyed) {
      wakeMainWebView(currentWebView())
      scheduleBackgroundResume()
    }
  }

  override fun onDestroy() {
    if (isDuplicateInstance) {
      super.onDestroy()
      return
    }
    synchronized(activeLock) {
      if (primaryRef?.get() === this) {
        primaryRef = null
      }
    }
    ++orientationToken
    ++bgResumeToken
    synchronized(deepLinkLock) {
      ++deepLinkGen
      pendingDeepLink = null
      deepLinkDeliveredWebView = null
    }
    portraitWaitPending = false
    stopPortraitWaiter()
    DynamicColorBridge.clearWebViewCache(backWebView)
    cancelInsetsRetries(hookedWebView)
    findViewById<View>(android.R.id.content)?.removeCallbacks(imeLayoutCheckRunnable)
    pendingImeLayoutCheck = false
    lastLayoutImeBottom = -1
    lastLayoutWebViewHeight = -1
    hookedWebView = null
    insetsRetriesScheduledFor = null
    insetsAppliedFor = null
    lastPushedInsetsScript = ""
    lastPushedInsetsWebView = null
    lastPushedBoldTextValue = ""
    lastPushedBoldTextWebView = null
    backgroundPlayActive = false
    inNativePip = false
    pipNotifiedActive = false
    pipExitedAwaitingResume = false
    webViewKeptResumedForPip = false
    webViewKeptResumedForBrowserFetch = false
    webViewTimersPaused = false
    if (::pipHelper.isInitialized) {
      pipHelper.release(this)
    }
    if (::browserFetchClient.isInitialized) {
      browserFetchClient.destroy()
    }
    MediaPlaybackService.clearActionDispatcher(mediaDispatcherToken)
    if (!isChangingConfigurations) {
      MediaPlaybackService.clear(applicationContext)
    }
    super.onDestroy()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    if (isDuplicateInstance) return
    DynamicColorBridge.invalidateCache()
    DynamicColorBridge.applySystemBarTheme(window, lastSystemBarDark)
    val content = findViewById<View>(android.R.id.content) ?: return
    ViewCompat.requestApplyInsets(content)
    pushInsets(content)
    pushDynamicColor(content)
    pushSystemBoldText(content, newConfig)
    content.postDelayed({
      DynamicColorBridge.applySystemBarTheme(window, lastSystemBarDark)
      pushInsets(content)
    }, 80L)
  }

  @Suppress("DEPRECATION")
  private fun configureSoftInputResize() {
    // Keep SOFT_INPUT_ADJUST_RESIZE for pre-Android 11 devices and OEM WebViews where
    // adjustUnspecified may fall back to adjustPan; keyboardOverlap() deducts any resize
    // already applied so --native-ime-overlap is never double-counted.
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    val existingPrimary = activeInstance()
    if (existingPrimary != null && existingPrimary !== this) {
      isDuplicateInstance = true
      super.onCreate(savedInstanceState)
      val forwardedLink = extractDeepLink(intent)
      val stagingAsync = SourceFileImports.capture(applicationContext, intent) {
        mainHandler.post {
          dispatchSourceFileEvent()
          if (!isFinishing && !isDestroyed) finish()
        }
      }
      bringPrimaryToFront(forwardedLink)
      if (!stagingAsync) {
        dispatchSourceFileEvent()
        finish()
      }
      return
    }
    synchronized(activeLock) {
      primaryRef = WeakReference(this)
    }
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    DynamicColorBridge.applySystemBarTheme(window, lastSystemBarDark)
    pipHelper = PictureInPictureHelper { action ->
      dispatchMediaAction(action, null, null)
    }
    pipHelper.register(this)
    browserFetchClient = BrowserFetchClient(
      activity = this,
      webViewProvider = { currentWebView() },
      allowInteractive = true,
      onInteractiveHidden = {
        webViewKeptResumedForBrowserFetch = false
        if (!isFinishing && !isDestroyed && !backgroundPlayActive && !inNativePip &&
            !webViewKeptResumedForPip && !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
          suspendMainWebView(
            currentWebView(),
            pauseTimers = !lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED),
          )
        }
      },
    )
    MediaPlaybackService.setActionDispatcher(mediaDispatcherToken) { action, positionMs, deltaMs ->
      dispatchMediaAction(action, positionMs, deltaMs)
    }
    onBackPressedDispatcher.addCallback(this, activityBackCallback)
    captureDeepLink(intent)
    captureSourceFile(intent)
    configureSoftInputResize()
    val content = findViewById<View>(android.R.id.content) ?: return
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val density = view.resources.displayMetrics.density.coerceAtLeast(1f)
      val top = (bars.top / density).roundToInt()
      val right = (bars.right / density).roundToInt()
      val bottom = (bars.bottom / density).roundToInt()
      val left = (bars.left / density).roundToInt()
      imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      barsStyle =
        "p('--native-sat','\${top}px');" +
          "p('--native-sar','\${right}px');" +
          "p('--native-sab','\${bottom}px');" +
          "p('--native-sal','\${left}px');"
      pushInsets(content)
      insets
    }
    content.viewTreeObserver.addOnGlobalLayoutListener {
      val wv = currentWebView()
      val curH = wv?.height ?: -1
      if ((insetsAppliedFor == null && insetsRetriesScheduledFor == null) ||
          (imeBottom > 0 && (imeBottom != lastLayoutImeBottom || curH != lastLayoutWebViewHeight))) {
        if (!pendingImeLayoutCheck) {
          pendingImeLayoutCheck = true
          content.postOnAnimation(imeLayoutCheckRunnable)
        }
      }
    }
    ViewCompat.requestApplyInsets(content)
  }
}
`;
  const normalize = (text) => text.trim().replace(/\s+/g, " ");
  const currentActivity = readFileSync(appActivityPath, "utf8");
  const normalized = normalize(currentActivity);
  const sourceFileHelper = join(root, "src-tauri", "android", "SourceFileImports.kt");
  const generatedHelper = join(dirname(appActivityPath), "SourceFileImports.kt");
  if (!existsSync(sourceFileHelper)) fail(sourceFileHelper, "缺少 Android 视频源文件接收器");
  if (!existsSync(generatedHelper) ||
      readFileSync(generatedHelper, "utf8") !== readFileSync(sourceFileHelper, "utf8")) {
    copyFileSync(sourceFileHelper, generatedHelper);
  }
  const sourceImportProxyHelper = join(root, "src-tauri", "android", "SourceImportProxyActivity.kt");
  const generatedImportProxy = join(dirname(appActivityPath), "SourceImportProxyActivity.kt");
  if (!existsSync(sourceImportProxyHelper)) fail(sourceImportProxyHelper, "缺少 Android 外部导入中转 Activity");
  if (!existsSync(generatedImportProxy) ||
      readFileSync(generatedImportProxy, "utf8") !== readFileSync(sourceImportProxyHelper, "utf8")) {
    copyFileSync(sourceImportProxyHelper, generatedImportProxy);
  }
  const dynamicColorHelper = join(root, "src-tauri", "android", "DynamicColorBridge.kt");
  const generatedDynamicColor = join(dirname(appActivityPath), "DynamicColorBridge.kt");
  if (!existsSync(dynamicColorHelper)) fail(dynamicColorHelper, "缺少 Android 动态取色桥接");
  if (!existsSync(generatedDynamicColor) ||
      readFileSync(generatedDynamicColor, "utf8") !== readFileSync(dynamicColorHelper, "utf8")) {
    copyFileSync(dynamicColorHelper, generatedDynamicColor);
  }
  const mediaServiceHelper = join(root, "src-tauri", "android", "MediaPlaybackService.kt");
  const generatedMediaService = join(dirname(appActivityPath), "MediaPlaybackService.kt");
  if (!existsSync(mediaServiceHelper)) fail(mediaServiceHelper, "缺少 Android 媒体播放前台服务");
  if (!existsSync(generatedMediaService) ||
      readFileSync(generatedMediaService, "utf8") !== readFileSync(mediaServiceHelper, "utf8")) {
    copyFileSync(mediaServiceHelper, generatedMediaService);
  }
  const pipHelperSource = join(root, "src-tauri", "android", "PictureInPictureHelper.kt");
  const generatedPipHelper = join(dirname(appActivityPath), "PictureInPictureHelper.kt");
  if (!existsSync(pipHelperSource)) fail(pipHelperSource, "缺少 Android 画中画辅助模块");
  if (!existsSync(generatedPipHelper) ||
      readFileSync(generatedPipHelper, "utf8") !== readFileSync(pipHelperSource, "utf8")) {
    copyFileSync(pipHelperSource, generatedPipHelper);
  }
  const generatedSourceBrowser = join(dirname(appActivityPath), "SourceBrowserActivity.kt");
  if (existsSync(generatedSourceBrowser)) {
    unlinkSync(generatedSourceBrowser);
  }
  const sourceBrowserFetchHelper = join(root, "src-tauri", "android", "SourceBrowserFetchBridge.kt");
  const generatedSourceBrowserFetch = join(dirname(appActivityPath), "SourceBrowserFetchBridge.kt");
  if (!existsSync(sourceBrowserFetchHelper)) fail(sourceBrowserFetchHelper, "缺少 Android 独立源站取页桥接模块");
  if (!existsSync(generatedSourceBrowserFetch) ||
      readFileSync(generatedSourceBrowserFetch, "utf8") !== readFileSync(sourceBrowserFetchHelper, "utf8")) {
    copyFileSync(sourceBrowserFetchHelper, generatedSourceBrowserFetch);
  }
  const lanNetworkHelper = join(root, "src-tauri", "android", "LanNetworkBridge.kt");
  const generatedLanNetwork = join(dirname(appActivityPath), "LanNetworkBridge.kt");
  if (!existsSync(lanNetworkHelper)) fail(lanNetworkHelper, "缺少 Android 局域网网卡桥接模块");
  if (!existsSync(generatedLanNetwork) ||
      readFileSync(generatedLanNetwork, "utf8") !== readFileSync(lanNetworkHelper, "utf8")) {
    copyFileSync(lanNetworkHelper, generatedLanNetwork);
  }
  // Also accept projects already generated with previous versions of this bridge.
  const previousPatchedHashes = new Set([
    "b09ed13318fa4c0fd3675364b791d18f7943b19929f9062e06c1fd11e8ae5d15",
    "9c299f3708da366bd7b17fe181ff77a213ace1a66af1a244ca5122944fd00d7e",
    "52a0435284e8cd76196b4e73ab2f8394f041675f7736af31e6c083aae4e72c31",
    "fd5f83e7377db5344964105d5a5eeaf332c598080ac1820c07e596c65b9f60e4",
    "875364ca6c68491074b33fb2eb1f222432d312c432a90972e949d0f0b2a76a92",
    "9abb4b0208333437310900b1fc5b1bf19d83db44d77dcdd14ae0158f2b9b4ff0",
    "ca8bce745da3ba68b20fefb4519dff510c5e5ec80e10d5c70cf607726bc7e893",
    "deb0f904aed65bd476c348675374934b650b06804a2f46a802f6b01554df78ec",
    "1de92db074a5045a9edeb0e8ad7f452d4ba473f460c4f05e6f251737c74f4a46",
    "a602deded9803687e68df0b522ca7f92b3980b3344ad9ac3f848055c56ef188e",
    "d508057ff67e11981a7e6603602482db454bc18553bcd1a75dd5b96bd3defdbb",
    "bbf2fd5a04004233234b80b9250049d711200581041d917962eb9da63a30c28d",
    "1cdbf16f3740c43773978ac08d2e8d3856698cf453253a61271cef579938df74",
    "ef1281def7960b21babd37fa7a17f53eaa4edc8d0e31392fef78dc05a9c2fe6b",
    "e75fe9108882924903bf834f5ddee4359b90b5ac9d234d4a0824f63ad7396dc1",
    "d1f8376833b35d565f5768aa8f04e13937e871cedc90198c74c9e7f5bba10197",
    "e7be875c652d4bf2d29a29520a6f141895c2d90e48a34779745bb5efae208b41",
    "a387d332893a18d0a82a86fc628c72ce955a8325a2459965595a5458cec5fc88",
    "a807d9dafebf177c202cde69d900c630383d77b4ea49fddf253fa4a3beebc104",
    "745a80ca0a96a69e55c6bc21140fd932468ec6285119301e3280cea979d1a34e",
    "29a8dc212d4f777dee9a531463a02090fde0a3bf0bcc42fce362da5ade173a67",
    "5ab5238d83a8085d163c803335c8e876916cad45aab939b60a2b386ae4982f70",
    "8f920514e4b88d50b75d8969ad00fad4c05e3da52c53f87d382caa8dd12d174d",
    "b892008726688bc85f7ff95deffbff9374cb15f61dcd6e60ee1b3c0c8181416e",
    "a59e0a93d10119357e2da4c9ce0db403830feab4a1547ab26b22828124493221",
    "8338da44e902d394776f29b5d5c47a2f6bd003baa33c70d11411c6556c4e4148",
    "011c301be7c78470d05e65c2c1574eb486bccced975e6acdf008b075f5f607b7",
    "79cc6dd3f3ed92b788195596c6e96acb52650199c73001846eda1f5efbc5eac2",
    "10d1a148c3c4723548ba40573d065030786b97411f37f34e1967a61fa310c24d",
    "3366bb51ecb75cac5d8bf29708efd7a3fe8993caba694d966ed6c2aefed229e1",
    "5e400ef489248a82c39fe34a8e8f09ea5ba979672c323577edf3bd5434084257",
    "fafdefdd0deab111d9ca7cb29fe66ca23d8fdf4f4a08852527cd9bc5cb7080f4",
    "17f3504aff3af3889fdb524f7f59d0952b5a4930c1c294bdbf5c0321ce37dced",
    "1fac13f6ff47fb0b0d49edb704af736527aad12f8320a45daa07fc7ee6ca640b",
    "7df5c0f008a4302b89251a3f07e15f538a57510cf8f591dea782a0520f697e79",
    "11f920df3c0474e9bd18be82512638d99979064d632524988850d600e46f11fb",
    "bf1efa1bb08c4b8496e364b781140cb921facb43f055ea49535e22732395f5cc",
    "b0862fc2b4d07302df59f560c7b56d725b91bb2bc02446b07074b923e9cf9c04",
    "12c366b9e3b50178b430597fa00f505644d697131eaf1d7fe55bfae1c6082962",
  ]);
  if (![templateActivity, patchedActivity].some((expected) => normalize(expected) === normalized) &&
      !previousPatchedHashes.has(createHash("sha256").update(normalized).digest("hex"))) {
    fail(appActivityPath, "MainActivity 与已知 Tauri 模板不同，请审阅原生改动后更新补丁");
  }
  if (normalized !== normalize(patchedActivity)) {
    writeFileSync(appActivityPath, patchedActivity);
  }
  console.log("[splash] Android 标准版系统栏、软键盘安全区、返回、深链与更新安装桥接已写入 MainActivity.kt");
}

// Release size optimization (shared by standard & TV Android builds): keep rules for Tauri/JS bridges,
// strip unused AndroidX locales, enable R8 resource shrinking, compress native .so in APK, and exclude license metadata.
const androidAppDir = join(root, "src-tauri", "gen", "android", "app");
const gradlePath = join(androidAppDir, "build.gradle.kts");
if (existsSync(gradlePath)) {
  const proguardPath = join(androidAppDir, "proguard-hghubx.pro");
  const proguardRules = `-keep class com.hghubx.** { *; }
-keep class app.tauri.** { *; }
-keepattributes *Annotation*
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
`;
  if (!existsSync(proguardPath) || readFileSync(proguardPath, "utf8") !== proguardRules) {
    writeFileSync(proguardPath, proguardRules);
  }

  const findAndroidClose = (source) => {
    const androidMatch = source.match(/(?:^|\n)android\s*\{/);
    if (!androidMatch) fail(gradlePath, "缺少 android { 块");
    let idx = androidMatch.index + androidMatch[0].length;
    let depth = 1;
    let closeIdx = -1;
    let quote = "";
    while (idx < source.length) {
      const ch = source[idx];
      const nextCh = source[idx + 1] || "";
      if (!quote && ch === "/" && nextCh === "/") {
        const nl = source.indexOf("\n", idx);
        idx = nl === -1 ? source.length : nl + 1;
        continue;
      }
      if (!quote && ch === "/" && nextCh === "*") {
        const end = source.indexOf("*/", idx + 2);
        idx = end === -1 ? source.length : end + 2;
        continue;
      }
      if (quote) {
        if (ch === "\\") { idx += 2; continue; }
        if (ch === quote) quote = "";
      } else {
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) { closeIdx = idx; break; }
        }
      }
      idx += 1;
    }
    if (closeIdx === -1) fail(gradlePath, "android { 块未正常闭合");
    return closeIdx;
  };

  const gradleRaw = readFileSync(gradlePath, "utf8");
  let gradleNext = gradleRaw;
  // Migrate deprecated defaultConfig.resourceConfigurations from earlier patched projects.
  gradleNext = gradleNext.replace(/\n[ \t]*resourceConfigurations\s*\+=\s*listOf\([^\n]*\)/g, "");
  const localeFilterLine = 'localeFilters += listOf("zh", "zh-rCN", "zh-rTW", "zh-rHK", "en")';
  if (!/\blocaleFilters\b/.test(gradleNext)) {
    const arMatch = gradleNext.match(/^\s{4}androidResources\s*\{/m);
    if (arMatch) {
      const insertAt = arMatch.index + arMatch[0].length;
      gradleNext =
        gradleNext.slice(0, insertAt) +
        `\n        ${localeFilterLine}` +
        gradleNext.slice(insertAt);
    } else {
      const closeIdx = findAndroidClose(gradleNext);
      const androidResourcesBlock = `    androidResources {\n        ${localeFilterLine}\n    }\n`;
      gradleNext = gradleNext.slice(0, closeIdx) + androidResourcesBlock + gradleNext.slice(closeIdx);
    }
  }
  if (!gradleNext.includes("// hghubx-size-opt")) {
    if (!/\bisShrinkResources\b/.test(gradleNext)) {
      const relMatch = gradleNext.match(/getByName\("release"\)\s*\{[\s\S]*?isMinifyEnabled\s*=\s*true/);
      if (!relMatch) fail(gradlePath, "缺少 release isMinifyEnabled 配置");
      const insertAt = relMatch.index + relMatch[0].length;
      gradleNext =
        gradleNext.slice(0, insertAt) +
        "\n            isShrinkResources = true" +
        gradleNext.slice(insertAt);
    }
    if (!/^\s{4}packaging\s*\{/m.test(gradleNext)) {
      const closeIdx = findAndroidClose(gradleNext);
      const packagingBlock = `    // hghubx-size-opt
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
        resources {
            excludes += listOf(
                "META-INF/LICENSE*",
                "META-INF/NOTICE*",
                "META-INF/AL2.0",
                "META-INF/LGPL2.1",
                "META-INF/*.kotlin_module",
                "META-INF/*.version",
                "DebugProbesKt.bin"
            )
        }
    }
`;
      gradleNext = gradleNext.slice(0, closeIdx) + packagingBlock + gradleNext.slice(closeIdx);
    }
  }
  if (!gradleNext.includes("// hghubx-wry-webview-client-thread-safety")) {
    const wryThreadSafetyBlock = `
// hghubx-wry-webview-client-thread-safety
// wry 0.57.x generates RustWebViewClient with an unsynchronized mutableMapOf() written from
// Chromium's multi-threaded IO pool inside shouldInterceptRequest; harden it before Kotlin compile.
val hghubxJavaSrcDir = layout.projectDirectory.dir("src/main/java").asFile
val patchWryWebViewClient = tasks.register("patchWryWebViewClient") {
    mustRunAfter(tasks.matching { it.name.startsWith("rustBuild") })
    doLast {
        if (!hghubxJavaSrcDir.exists()) return@doLast
        hghubxJavaSrcDir.walkTopDown()
            .filter { it.isFile && it.name == "RustWebViewClient.kt" }
            .forEach { target ->
                val original = target.readText(Charsets.UTF_8)
                var updated = original
                updated = updated.replace(
                    "private val interceptedState = mutableMapOf<String, Boolean>()",
                    "private val interceptedState = java.util.concurrent.ConcurrentHashMap<String, Boolean>()"
                )
                updated = updated.replace(
                    "    private var lastInterceptedUrl: Uri? = null",
                    "    @Volatile private var lastInterceptedUrl: Uri? = null"
                )
                updated = updated.replace(
                    "    private var pendingUrlRedirect: String? = null",
                    "    @Volatile private var pendingUrlRedirect: String? = null"
                )
                updated = updated.replace(
                    "            interceptedState[request.url.toString()] = response != null",
                    "            if (request.isForMainFrame) { interceptedState[request.url.toString()] = response != null }"
                )
                if (updated != original) {
                    target.writeText(updated, Charsets.UTF_8)
                    println("[hghubx] Patched \${target.name} for thread-safe shouldInterceptRequest")
                }
            }
    }
}
tasks.matching { it.name.startsWith("compile") && it.name.endsWith("Kotlin") }.configureEach {
    dependsOn(patchWryWebViewClient)
}
`;
    gradleNext = gradleNext.trimEnd() + "\n" + wryThreadSafetyBlock;
  }
  if (!gradleNext.includes("// hghubx-wry-permission-queue")) {
    const wryPermissionQueueBlock = `
// hghubx-wry-permission-queue
// wry 0.57.x generates WryActivity with a single mutable permissionListener overwritten by
// concurrent requests and RustWebChromeClient.grantPermissionRequest without an already-granted
// short-circuit; serialize/coalesce permission requests and harden grant/deny before Kotlin compile.
val hghubxPermJavaSrcDir = layout.projectDirectory.dir("src/main/java").asFile
val patchWryPermissions = tasks.register("patchWryPermissions") {
    mustRunAfter(tasks.matching { it.name.startsWith("rustBuild") })
    doLast {
        if (!hghubxPermJavaSrcDir.exists()) return@doLast
        hghubxPermJavaSrcDir.walkTopDown()
            .filter { it.isFile && (it.name == "WryActivity.kt" || it.name == "RustWebChromeClient.kt") }
            .forEach { target ->
                val original = target.readText(Charsets.UTF_8)
                var updated = original
                if (target.name == "WryActivity.kt" && !updated.contains("permissionActiveListeners")) {
                    updated = updated.replace(
                        "    private var permissionListener: ((Boolean?) -> Unit)? = null",
                        listOf(
                            "    private var permissionListener: ((Boolean?) -> Unit)? = null",
                            "    private val permissionQueue = java.util.ArrayDeque<Pair<Array<String>, MutableList<(Boolean?) -> Unit>>>()",
                            "    private var permissionActivePermissions: Array<String>? = null",
                            "    private var permissionActiveListeners: MutableList<(Boolean?) -> Unit>? = null",
                        ).joinToString("\\n")
                    )
                    updated = updated.replace(
                        listOf(
                            "    fun requestPermissions(permissions: Array<String>, listener: (Boolean?) -> Unit) {",
                            "        permissionListener = listener",
                            "        permissionLauncher.launch(permissions)",
                            "    }",
                        ).joinToString("\\n"),
                        listOf(
                            "    fun requestPermissions(permissions: Array<String>, listener: (Boolean?) -> Unit) {",
                            "        val runOnMain = Runnable {",
                            "            if (isFinishing || isDestroyed) {",
                            "                try { listener(false) } catch (_: Throwable) {}",
                            "                return@Runnable",
                            "            }",
                            "            if (permissions.isEmpty() || PermissionHelper.hasPermissions(this, permissions)) {",
                            "                try { listener(true) } catch (_: Throwable) {}",
                            "                return@Runnable",
                            "            }",
                            "            val key = permissions.toSet()",
                            "            val activeListeners = permissionActiveListeners",
                            "            if (activeListeners != null) {",
                            "                if (permissionActivePermissions?.toSet() == key) {",
                            "                    activeListeners.add(listener)",
                            "                    return@Runnable",
                            "                }",
                            "                val existing = permissionQueue.firstOrNull { it.first.toSet() == key }",
                            "                if (existing != null) {",
                            "                    existing.second.add(listener)",
                            "                    return@Runnable",
                            "                }",
                            "                permissionQueue.addLast(permissions to mutableListOf(listener))",
                            "                return@Runnable",
                            "            }",
                            "            permissionQueue.addLast(permissions to mutableListOf(listener))",
                            "            startOrDrainPermissions()",
                            "        }",
                            "        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {",
                            "            runOnMain.run()",
                            "        } else {",
                            "            runOnUiThread(runOnMain)",
                            "        }",
                            "    }",
                            "",
                            "    private fun startOrDrainPermissions() {",
                            "        while (permissionActiveListeners == null && permissionQueue.isNotEmpty()) {",
                            "            val (nextPermissions, nextListeners) = permissionQueue.removeFirst()",
                            "            if (isFinishing || isDestroyed) {",
                            "                nextListeners.forEach { try { it(false) } catch (_: Throwable) {} }",
                            "                continue",
                            "            }",
                            "            if (nextPermissions.isEmpty() || PermissionHelper.hasPermissions(this, nextPermissions)) {",
                            "                nextListeners.forEach { try { it(true) } catch (_: Throwable) {} }",
                            "                continue",
                            "            }",
                            "            permissionActivePermissions = nextPermissions",
                            "            permissionActiveListeners = nextListeners",
                            "            try {",
                            "                permissionLauncher.launch(nextPermissions)",
                            "                return",
                            "            } catch (_: Throwable) {",
                            "                val failed = permissionActiveListeners",
                            "                permissionActiveListeners = null",
                            "                permissionActivePermissions = null",
                            "                failed?.forEach { try { it(false) } catch (_: Throwable) {} }",
                            "            }",
                            "        }",
                            "    }",
                        ).joinToString("\\n")
                    )
                    updated = updated.replace(
                        listOf(
                            "        permissionLauncher = registerForActivityResult(",
                            "            ActivityResultContracts.RequestMultiplePermissions(),",
                            "        ) { isGranted ->",
                            "            permissionListener?.let { listener ->",
                            "                val allGranted = isGranted.values.all { it }",
                            "                listener(allGranted)",
                            "            }",
                            "        }",
                        ).joinToString("\\n"),
                        listOf(
                            "        permissionLauncher = registerForActivityResult(",
                            "            ActivityResultContracts.RequestMultiplePermissions(),",
                            "        ) { isGranted ->",
                            "            val listeners = permissionActiveListeners",
                            "            permissionActiveListeners = null",
                            "            permissionActivePermissions = null",
                            "            val allGranted = isGranted.isNotEmpty() && isGranted.values.all { it }",
                            "            if (listeners != null) {",
                            "                listeners.forEach { try { it(allGranted) } catch (_: Throwable) {} }",
                            "            } else {",
                            "                permissionListener?.let { listener ->",
                            "                    permissionListener = null",
                            "                    try { listener(allGranted) } catch (_: Throwable) {}",
                            "                }",
                            "            }",
                            "            startOrDrainPermissions()",
                            "        }",
                        ).joinToString("\\n")
                    )
                    updated = updated.replace(
                        listOf(
                            "    override fun onDestroy() {",
                            "        super.onDestroy()",
                        ).joinToString("\\n"),
                        listOf(
                            "    override fun onDestroy() {",
                            "        val active = permissionActiveListeners",
                            "        permissionActiveListeners = null",
                            "        permissionActivePermissions = null",
                            "        permissionListener = null",
                            "        val queued = ArrayList(permissionQueue)",
                            "        permissionQueue.clear()",
                            "        active?.forEach { try { it(false) } catch (_: Throwable) {} }",
                            "        queued.forEach { (_, listeners) -> listeners.forEach { try { it(false) } catch (_: Throwable) {} } }",
                            "        super.onDestroy()",
                        ).joinToString("\\n")
                    )
                }
                if (target.name == "RustWebChromeClient.kt" && !updated.contains("try { request.grant(resources) }")) {
                    updated = updated.replace(
                        listOf(
                            "    if (permissionList.isNotEmpty() && isRequestPermissionRequired) {",
                            "      val permissions = permissionList.toTypedArray()",
                            "      activity.requestPermissions(permissions) { isGranted ->",
                            "        if (isGranted == true) {",
                            "          request.grant(resources)",
                            "        } else {",
                            "          request.deny()",
                            "        }",
                            "      }",
                            "    } else {",
                            "      request.grant(resources)",
                            "    }",
                        ).joinToString("\\n"),
                        listOf(
                            "    if (permissionList.isNotEmpty() && isRequestPermissionRequired) {",
                            "      val permissions = permissionList.toTypedArray()",
                            "      if (PermissionHelper.hasPermissions(activity, permissions)) {",
                            "        try { request.grant(resources) } catch (_: Throwable) {}",
                            "      } else {",
                            "        activity.requestPermissions(permissions) { isGranted ->",
                            "          try {",
                            "            if (isGranted == true) {",
                            "              request.grant(resources)",
                            "            } else {",
                            "              request.deny()",
                            "            }",
                            "          } catch (_: Throwable) {}",
                            "        }",
                            "      }",
                            "    } else {",
                            "      try { request.grant(resources) } catch (_: Throwable) {}",
                            "    }",
                        ).joinToString("\\n")
                    )
                }
                if (updated != original) {
                    target.writeText(updated, Charsets.UTF_8)
                    println("[hghubx] Patched \${target.name} for serialized/short-circuited runtime permissions")
                }
            }
    }
}
tasks.matching { it.name.startsWith("compile") && it.name.endsWith("Kotlin") }.configureEach {
    dependsOn(patchWryPermissions)
}
`;
    gradleNext = gradleNext.trimEnd() + "\n" + wryPermissionQueueBlock;
  }
  if (!gradleNext.includes("// hghubx-wry-render-process-gone")) {
    const wryRenderProcessGoneBlock = `
// hghubx-wry-render-process-gone
// wry 0.57.x generates RustWebViewClient without overriding onRenderProcessGone, so any Android
// WebView renderer crash or system OOM kill triggers Chromium's fatal host-process abort.
// Destroy the dead WebView and recreate the host WryActivity while preserving wry/tao Rust window
// state via isChangingConfigurations(), with an anti-loop throttle to avoid infinite recreate loops.
val hghubxRenderJavaSrcDir = layout.projectDirectory.dir("src/main/java").asFile
val patchWryRenderProcessGone = tasks.register("patchWryRenderProcessGone") {
    mustRunAfter(tasks.matching {
        it.name.startsWith("rustBuild") ||
            it.name == "patchWryWebViewClient" ||
            it.name == "patchWryPermissions"
    })
    doLast {
        if (!hghubxRenderJavaSrcDir.exists()) return@doLast
        hghubxRenderJavaSrcDir.walkTopDown()
            .filter { it.isFile && (it.name == "WryActivity.kt" || it.name == "RustWebViewClient.kt") }
            .forEach { target ->
                val original = target.readText(Charsets.UTF_8)
                var updated = original
                if (target.name == "WryActivity.kt" && !updated.contains("hghubxRecreatingForRenderLoss")) {
                    updated = updated.replace(
                        "    var id: Int = 0",
                        listOf(
                            "    var id: Int = 0",
                            "    @Volatile internal var hghubxRecreatingForRenderLoss: Boolean = false",
                            "",
                            "    override fun isChangingConfigurations(): Boolean {",
                            "        return (hghubxRecreatingForRenderLoss && !isFinishing) || super.isChangingConfigurations()",
                            "    }",
                        ).joinToString("\\n")
                    )
                    updated = updated.replace(
                        listOf(
                            "        if (::mWebView.isInitialized) {",
                            "            mWebView.onPause()",
                            "        }",
                        ).joinToString("\\n"),
                        listOf(
                            "        if (::mWebView.isInitialized && !hghubxRecreatingForRenderLoss) {",
                            "            try { mWebView.onPause() } catch (_: Throwable) {}",
                            "        }",
                        ).joinToString("\\n")
                    )
                }
                if (target.name == "RustWebViewClient.kt" && !updated.contains("override fun onRenderProcessGone")) {
                    updated = updated.replace(
                        "    var currentUrl: String = \\"about:blank\\"",
                        listOf(
                            "    var currentUrl: String = \\"about:blank\\"",
                            "    private val hghubxHostContextRef = java.lang.ref.WeakReference(context)",
                        ).joinToString("\\n")
                    )
                    updated = updated.replace(
                        listOf(
                            "        } else {",
                            "            super.onReceivedError(view, request, error)",
                            "        }",
                            "    }",
                        ).joinToString("\\n"),
                        listOf(
                            "        } else {",
                            "            super.onReceivedError(view, request, error)",
                            "        }",
                            "    }",
                            "",
                            "    companion object {",
                            "        private val hghubxRenderRecoveryLock = Any()",
                            "        private var hghubxLastRenderRecoveryAtMs: Long = 0L",
                            "        private var hghubxRenderRecoveryWindowStartMs: Long = 0L",
                            "        private var hghubxRenderRecoveryCount: Int = 0",
                            "    }",
                            "",
                            "    private fun hghubxFindWryActivity(ctx: Context?): WryActivity? {",
                            "        var cur = ctx",
                            "        var depth = 0",
                            "        while (cur != null && depth++ < 16) {",
                            "            if (cur is WryActivity) return cur",
                            "            cur = (cur as? android.content.ContextWrapper)?.baseContext",
                            "        }",
                            "        return null",
                            "    }",
                            "",
                            "    @android.annotation.TargetApi(android.os.Build.VERSION_CODES.O)",
                            "    override fun onRenderProcessGone(",
                            "        view: WebView,",
                            "        detail: RenderProcessGoneDetail",
                            "    ): Boolean {",
                            "        val didCrash = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {",
                            "            try { detail.didCrash() } catch (_: Throwable) { true }",
                            "        } else {",
                            "            true",
                            "        }",
                            "        val priority = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {",
                            "            try { detail.rendererPriorityAtExit() } catch (_: Throwable) { -1 }",
                            "        } else {",
                            "            -1",
                            "        }",
                            "        android.util.Log.e(",
                            "            \\"HGhubXWebView\\",",
                            "            \\"WebView render process gone (didCrash=\\" + didCrash + \\", priority=\\" + priority + \\")\\"",
                            "        )",
                            "        val activity = hghubxFindWryActivity(view.context) ?: hghubxFindWryActivity(hghubxHostContextRef.get())",
                            "        if (activity == null || activity.isFinishing || activity.isDestroyed) {",
                            "            return false",
                            "        }",
                            "        if (activity.hghubxRecreatingForRenderLoss) {",
                            "            return true",
                            "        }",
                            "        val now = android.os.SystemClock.elapsedRealtime()",
                            "        val allowRecover = synchronized(hghubxRenderRecoveryLock) {",
                            "            if (hghubxRenderRecoveryWindowStartMs == 0L || now - hghubxRenderRecoveryWindowStartMs > 60_000L) {",
                            "                hghubxRenderRecoveryWindowStartMs = now",
                            "                hghubxRenderRecoveryCount = 0",
                            "            }",
                            "            val cooledDown = hghubxLastRenderRecoveryAtMs == 0L || now - hghubxLastRenderRecoveryAtMs >= 5_000L",
                            "            if (cooledDown && hghubxRenderRecoveryCount < 2) {",
                            "                hghubxLastRenderRecoveryAtMs = now",
                            "                hghubxRenderRecoveryCount += 1",
                            "                true",
                            "            } else {",
                            "                false",
                            "            }",
                            "        }",
                            "        if (!allowRecover) {",
                            "            android.util.Log.e(",
                            "                \\"HGhubXWebView\\",",
                            "                \\"WebView render process crash loop detected; letting system terminate\\"",
                            "            )",
                            "            return false",
                            "        }",
                            "        try {",
                            "            (view.parent as? android.view.ViewGroup)?.removeView(view)",
                            "        } catch (_: Throwable) {}",
                            "        try {",
                            "            view.destroy()",
                            "        } catch (_: Throwable) {}",
                            "        activity.hghubxRecreatingForRenderLoss = true",
                            "        Handler(Looper.getMainLooper()).post {",
                            "            if (activity.isFinishing || activity.isDestroyed) {",
                            "                activity.hghubxRecreatingForRenderLoss = false",
                            "                return@post",
                            "            }",
                            "            try {",
                            "                activity.recreate()",
                            "            } catch (ex: Throwable) {",
                            "                activity.hghubxRecreatingForRenderLoss = false",
                            "                android.util.Log.e(\\"HGhubXWebView\\", \\"Failed to recreate Activity after render process loss\\", ex)",
                            "            }",
                            "        }",
                            "        return true",
                            "    }",
                        ).joinToString("\\n")
                    )
                }
                if (updated != original) {
                    target.writeText(updated, Charsets.UTF_8)
                    println("[hghubx] Patched \${target.name} for WebView render-process recovery")
                }
            }
    }
}
tasks.matching { it.name.startsWith("compile") && it.name.endsWith("Kotlin") }.configureEach {
    dependsOn(patchWryRenderProcessGone)
}
`;
    gradleNext = gradleNext.trimEnd() + "\n" + wryRenderProcessGoneBlock;
  }
  if (gradleNext !== gradleRaw) {
    writeFileSync(gradlePath, gradleNext);
  }
  console.log("[splash] Android 构建体积优化与 Wry 并发/权限/渲染恢复安全补丁已写入 build.gradle.kts");
}
