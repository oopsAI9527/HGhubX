import type { InstalledSourceSummary, TvSyncHistoryItem } from "../api/api";

export type LanDeviceKind = "phone" | "desktop" | "tv";
export type LanEdition = "standard" | "tv";
export type LanConnectStatus = "connected" | "rejected" | "timeout" | "cancelled";
export type LanCatalogStatus = "new" | "upgrade" | "same" | "older" | "conflict";
export type LanHandoffKind = "video" | "post";

export const LAN_EVENTS = {
  peersChanged: "hg:lan-peers-changed",
  incomingRequest: "hg:lan-incoming-request",
  outgoingSas: "hg:lan-outgoing-sas",
  sessionConnected: "hg:lan-session-connected",
  sessionClosed: "hg:lan-session-closed",
  sourcesReceived: "hg:lan-sources-received",
  syncReceived: "hg:lan-sync-received",
  handoff: "hg:lan-handoff",
  sourceCookiesUpdated: "hg:source-cookies-updated",
} as const;

export type LanSessionInfo = {
  deviceId: string;
  deviceName: string;
  deviceKind: LanDeviceKind;
  edition: LanEdition;
  discoverable: boolean;
  allowBackground: boolean;
  ip: string;
  ips: string[];
  port: number;
  qrUrl?: string | null;
  pairCode?: string | null;
  expiresInSec?: number | null;
  localNetworkError?: string | null;
};

export type LanDeviceConfig = {
  deviceId: string;
  deviceName: string;
  allowBackground: boolean;
};

export type LanDiscoveredPeer = {
  deviceId: string;
  name: string;
  kind: LanDeviceKind;
  edition: LanEdition;
  appVersion: string;
  ip: string;
  port: number;
  protocolVersion: number;
  paired: boolean;
  pairId?: string | null;
  lastSeenAt: number;
  online: boolean;
  caps: string[];
  /** Optional local enrichment from `lan_list_peers` for UI display. */
  lastSyncedAt?: number | null;
};

export type LanPairedPeerSummary = {
  pairId: string;
  peerDeviceId: string;
  name: string;
  lastIp: string;
  lastPort: number;
  pairedAt: number;
  lastSyncedAt: number;
  protocolVersion?: number;
  peerKind?: LanDeviceKind | string;
  peerEdition?: LanEdition | string;
};

export type LanConnectResult = {
  status: LanConnectStatus;
  sessionId?: string | null;
  peer?: LanDiscoveredPeer | null;
  pairId?: string | null;
  sas?: string | null;
};

export type LanIncomingRequest = {
  reqId: string;
  fromDeviceId: string;
  fromName: string;
  fromKind: LanDeviceKind;
  fromEdition: LanEdition;
  ip: string;
  sas: string;
  wantRemember: boolean;
  expiresInSec: number;
};

export type LanOutgoingSas = {
  reqId: string;
  peerName: string;
  sas: string;
};

export type LanCatalogItem = {
  id: string;
  name: string;
  version: string;
  codeSha256: string;
  active: boolean;
  isDemo: boolean;
  statusWithPeer: LanCatalogStatus;
};

export type LanPeerCatalog = {
  peerDeviceId: string;
  peerName: string;
  peerKind: LanDeviceKind;
  peerEdition: LanEdition;
  localSources: LanCatalogItem[];
  peerSources: LanCatalogItem[];
};

export type LanSourceTransferFailure = {
  id: string;
  error: string;
};

export type LanSourceTransferReport = {
  ok: boolean;
  imported: InstalledSourceSummary[];
  skipped: string[];
  failed: LanSourceTransferFailure[];
};

export type LanSourceLibraryBucket = {
  favoritesKnown: boolean;
  favs: number[];
  postFavs: number[];
  history: TvSyncHistoryItem[];
};

export type LanSourceOrgEntry = {
  alias?: string | null;
  group?: string | null;
  /** Ordered group names, including the legacy primary group. IDs are device-local. */
  groups?: readonly string[];
  note?: string | null;
  pinned?: boolean;
};

export type LanSyncContentPrefs = {
  blockedTags: string[];
  pinnedTags: string[];
};

export type LanSyncPlaybackPrefs = {
  preferHevc?: boolean | null;
  autoLine?: boolean | null;
  lineBySource?: Record<string, string>;
};

export type LanSyncPayload = {
  libraries?: Record<string, LanSourceLibraryBucket>;
  contentPrefs?: LanSyncContentPrefs | null;
  sourceOrg?: Record<string, LanSourceOrgEntry>;
  playbackPrefs?: LanSyncPlaybackPrefs | null;
};

export type LanSyncStateResult = {
  ok: boolean;
  remotePayload?: LanSyncPayload | null;
};

export type LanHandoffPayload = {
  sourceId: string;
  kind: LanHandoffKind;
  id: number;
  title?: string | null;
  ep?: number | null;
  positionSecs?: number | null;
};

export type LanHandoffResult = {
  ok: boolean;
  sourceInstalled: boolean;
};

export type LanHandoffEvent = {
  fromDeviceId: string;
  fromName: string;
  fromKind: LanDeviceKind;
  payload: LanHandoffPayload;
  sourceInstalled: boolean;
};

export type LanSessionConnectedEvent = {
  sessionId: string;
  peer: LanDiscoveredPeer;
  pairId?: string | null;
  sas?: string | null;
};

export type LanSessionClosedEvent = {
  sessionId: string;
  reason?: string | null;
};

export type LanSyncReceivedEvent = {
  fromDeviceId: string;
  fromName: string;
  payload: LanSyncPayload;
};

export type LanActiveSession = {
  sessionId: string;
  peer: LanDiscoveredPeer;
  pairId?: string | null;
  sas?: string | null;
};

export type LanCookiePushReport = {
  sourceId: string;
  cookieCount: number;
  originCount: number;
};

export type SourceCookiesUpdatedEvent = {
  sourceId?: string | null;
  sourceName?: string | null;
  fromLan?: boolean;
  fromName?: string | null;
  cookieCount: number;
  originCount?: number;
};

export type LanSourcesReceivedEvent = {
  fromDeviceId: string;
  fromName: string;
  imported: InstalledSourceSummary[];
  skipped: string[];
};
