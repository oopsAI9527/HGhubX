import { getKnownLocaleLabels, N_, tr, type MessageKey } from "../../shared/i18n";
import { PLAYBACK_BUTTONS } from "../../shared/model/playbackControls";

export const SETTING_GROUP_TITLES = {
  general: N_("settings.group.general"),
  playback: N_("settings.group.playback"),
  content: N_("settings.group.content"),
  sources: N_("nav.sources"),
  lan: N_("lan.title"),
  network: N_("settings.group.network"),
  storage: N_("settings.group.storage"),
  about: N_("settings.group.about"),
} as const;

export type SettingGroup = keyof typeof SETTING_GROUP_TITLES;

export const SETTING_GROUPS: readonly SettingGroup[] = [
  "general",
  "playback",
  "content",
  "sources",
  "lan",
  "network",
  "storage",
  "about",
];

export type SettingsSearchEnv = {
  isMobile: boolean;
  hasLines: boolean;
  hasPictureEnhance: boolean;
  hasAmbientGlow: boolean;
  hasBalanceVolume: boolean;
  hasUiStyle: boolean;
  hasDynamicColor: boolean;
  hasAutoPip: boolean;
};

type KeywordSpec = {
  localized: readonly MessageKey[];
  raw?: readonly string[];
};

const BASE_KEYWORDS: Record<SettingGroup, KeywordSpec> = {
  general: {
    localized: [
      N_("settings.group.general"),
      N_("settings.appearanceMode"),
      N_("settings.theme"),
      N_("settings.auto"),
      N_("settings.light"),
      N_("settings.dark"),
      N_("settings.startupPage"),
      N_("settings.language.title"),
      N_("i18n.interfaceLanguage"),
      N_("settings.languagePack"),
    ],
  },
  playback: {
    localized: [
      N_("settings.group.playback"),
      N_("settings.fixedPlaybackSpeed"),
      N_("feed.playbackSpeed"),
      N_("common.speed"),
      N_("settings.muteOnStartup"),
      N_("common.mute"),
      N_("feed.preferHd"),
      N_("settings.backgroundPlay"),
      N_("settings.skipIntro"),
      N_("settings.skipOutro"),
      N_("settings.autoHideIdlePlaybackControls"),
      N_("settings.fadeTransparency"),
      N_("danmaku.title"),
    ],
    raw: ["HEVC", "danmaku", "danmu", "弹幕", "彈幕"],
  },
  content: {
    localized: [
      N_("settings.group.content"),
      N_("content.contentFiltering"),
      N_("content.hideUntaggedVideos"),
      N_("content.addBlockedTag"),
      N_("common.blockedTags"),
      N_("content.blockedTags"),
    ],
  },
  sources: {
    localized: [
      N_("nav.sources"),
    ],
  },
  lan: {
    localized: [
      N_("lan.title"),
      N_("lan.sendSources"),
      N_("lan.syncData"),
      N_("lan.handoffTitle"),
      N_("lan.qrAndManual"),
      N_("settings.connectTv"),
    ],
    raw: ["TV", "QR", "LAN", "Wi-Fi", "手机同步", "连接 TV", "投屏", "接力"],
  },
  network: {
    localized: [
      N_("settings.group.network"),
      N_("settings.network"),
      N_("network.proxyAccess"),
      N_("network.proxyMode"),
      N_("network.proxyUrl"),
      N_("network.proxyUsername"),
      N_("network.proxyPassword"),
      N_("network.customProxy"),
      N_("common.direct"),
      N_("settings.strictSecurityMode"),
      N_("settings.compatibilityMode"),
    ],
    raw: ["HTTP", "HTTPS", "SOCKS"],
  },
  storage: {
    localized: [
      N_("settings.group.storage"),
      N_("settings.localLibrary"),
      N_("settings.cacheLimit"),
      N_("settings.clearCache"),
      N_("settings.siteCookies"),
      N_("source.siteAccess"),
      N_("settings.unlimited"),
      N_("settings.group.diagnostics"),
      N_("settings.networkDiagnostics"),
      N_("settings.playbackDiagnosticLog"),
      N_("settings.exportDiagnosticLog"),
      N_("settings.logLimit"),
      N_("settings.clearLogs"),
      N_("settings.logStorageLocation"),
    ],
    raw: ["DNS", "HTTP", "Cookie", "Cookies"],
  },
  about: {
    localized: [
      N_("settings.group.about"),
      N_("common.checkForUpdates"),
      N_("settings.aboutHghubx"),
      N_("common.termsOfUseAndDisclaimer"),
    ],
    raw: ["HGhubX"],
  },
};

export function availableSettingGroups(_env: Pick<SettingsSearchEnv, "isMobile">): SettingGroup[] {
  return [...SETTING_GROUPS];
}

function groupHaystack(group: SettingGroup, env: SettingsSearchEnv, summary?: string): string {
  const spec = BASE_KEYWORDS[group];
  const parts: string[] = [
    ...spec.localized.map((key) => tr(key)),
    ...(spec.raw ?? []),
  ];
  if (group === "general") {
    if (env.isMobile) {
      parts.push(tr(N_("settings.hapticFeedback")));
    }
    if (env.hasUiStyle) {
      parts.push(
        tr(N_("settings.uiStyle")),
        tr(N_("settings.uiStyleMd3")),
        tr(N_("settings.uiStyleClassic")),
        "Material 3",
        "Material Design 3",
        "MD3",
        "iOS",
      );
    }
    if (env.hasDynamicColor) {
      parts.push(
        tr(N_("settings.dynamicColor")),
        tr(N_("settings.dynamicColorDesc")),
        tr(N_("settings.dynamicColorStyle")),
        tr(N_("settings.dynamicColorSpec")),
        "Material You",
        "MD3",
        "TonalSpot",
        "Neutral",
        "Vibrant",
        "Expressive",
        "Rainbow",
        "FruitSalad",
        "Monochrome",
        "Fidelity",
        "Content",
        "SPEC_2021",
        "SPEC_2025",
      );
    }
    parts.push(...getKnownLocaleLabels());
  }
  if (group === "playback") {
    if (env.isMobile) {
      parts.push(
        tr(N_("settings.oledBurnInProtection")),
        "OLED",
        tr(N_("settings.group.controls")),
        tr(N_("settings.onScreenButtons")),
        tr(N_("settings.minimalView")),
        tr(N_("settings.restoreScreenButtons")),
        ...PLAYBACK_BUTTONS.map((button) => tr(button.label)),
      );
    }
    if (env.hasPictureEnhance) {
      parts.push(tr(N_("common.pictureEnhancement")), tr(N_("player.enhancementStrength")));
    }
    if (env.hasAmbientGlow) {
      parts.push(tr(N_("settings.ambientGlow")));
    }
    if (env.hasBalanceVolume) {
      parts.push(tr(N_("settings.balanceVolume")));
    }
    if (env.hasAutoPip) {
      parts.push(tr(N_("settings.autoPip")), "PiP");
    }
  }
  if (group === "sources" && env.hasLines) {
    parts.push(
      tr(N_("settings.playbackLine")),
      tr(N_("settings.autoLineSelection")),
      tr(N_("network.mirrorLines")),
      tr(N_("network.customMirror")),
      tr(N_("common.switchLine")),
    );
  }
  if (summary) parts.push(summary);
  return parts.join("\n").toLowerCase();
}

export function matchSettingGroups(
  query: string,
  env: SettingsSearchEnv,
  summaries?: Partial<Record<SettingGroup, string>>,
): SettingGroup[] {
  const groups = availableSettingGroups(env);
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return groups;
  return groups.filter((group) => {
    const haystack = groupHaystack(group, env, summaries?.[group]);
    return tokens.every((token) => haystack.includes(token));
  });
}
