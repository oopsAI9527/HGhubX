import { formatApiErrorReason, formatErrorWithCode } from "../../shared/api/errorFormat";
import { tr } from "../../shared/i18n";

export function mediaErrorMessage(error: MediaError | null): string {
  switch (error?.code) {
    case 2:
      return formatErrorWithCode(tr("player.networkErrorVideoFailedToLoad"), "MEDIA_NET");
    case 3:
      return formatErrorWithCode(tr("player.videoDecodeErrorPleaseRetry"), "MEDIA_DECODE");
    case 4:
      // Native media also reports this code for failed resource requests.
      return formatErrorWithCode(tr("player.videoFailedToLoadPleaseRetry"), "MEDIA_LOAD_FAILED");
    default:
      return formatErrorWithCode(tr("player.videoFailedToLoadPleaseRetry"), "MEDIA_ERR");
  }
}

function mediaHttpMessage(status: number): string | null {
  if (status === 401) {
    return formatErrorWithCode(tr("player.mediaAuthRequired"), "HTTP_401");
  }
  if (status === 403) {
    return formatErrorWithCode(tr("player.mediaSourceDeniedAccessPossibleRegion"), "HTTP_403");
  }
  if (status === 451) {
    return formatErrorWithCode(tr("player.mediaRegionBlocked"), "HTTP_451");
  }
  if (status === 404 || status === 410) {
    return formatErrorWithCode(tr("player.videoResourceMissingOrExpiredSwitch"), `HTTP_${status}`);
  }
  if (status === 429) {
    return formatErrorWithCode(tr("player.mediaRateLimited"), "HTTP_429");
  }
  if (status === 504) {
    return formatErrorWithCode(tr("player.mediaSourceTimedOutPossibleRegion"), "HTTP_504");
  }
  if (status === 500 || status === 502 || status === 503) {
    return formatErrorWithCode(tr("player.mediaUpstreamServerError"), `HTTP_${status}`);
  }
  return null;
}

function classifyProxyMediaError(proxyError?: string): string | null {
  const raw = (proxyError ?? "").trim();
  if (!raw) return null;
  if (raw.includes("SEC_POLICY_HTTPS_DOWNGRADE")) {
    return formatApiErrorReason("SEC_POLICY_HTTPS_DOWNGRADE");
  }
  if (raw.includes("SEC_POLICY_HTTPS_ONLY")) {
    return formatApiErrorReason("SEC_POLICY_HTTPS_ONLY");
  }
  if (raw.includes("SEC_POLICY_PRIVATE_ADDR") || raw.includes("SEC_POLICY_LOCAL_HOST")) {
    return formatApiErrorReason("SEC_POLICY_PRIVATE_ADDR");
  }
  if (raw.includes("SEC_POLICY_ALLOWLIST")) {
    return formatApiErrorReason("SEC_POLICY_ALLOWLIST");
  }
  if (raw.includes("SEC_POLICY")) {
    return formatApiErrorReason("SEC_POLICY");
  }
  if (raw === "MEDIA_PLAYLIST_HTML" || (raw.includes("not an HLS playlist") && /text\/html|3c21444f|3c68746d|3c48544d/i.test(raw))) {
    return formatErrorWithCode(tr("player.playlistReturnedHtmlPage"), "MEDIA_PLAYLIST_HTML");
  }
  if (raw === "MEDIA_PLAYLIST_INVALID" || raw.includes("not an HLS playlist") || raw.includes("not valid UTF-8") || raw.includes("invalid playlist encoding")) {
    return formatErrorWithCode(tr("player.playlistFormatInvalid"), "MEDIA_PLAYLIST_INVALID");
  }
  if (raw === "MEDIA_UNWRAP_FAILED" || raw.includes("PNG playlist") || raw.includes("PNG segment unwrap")) {
    return formatErrorWithCode(tr("player.mediaUnwrapFailed"), "MEDIA_UNWRAP_FAILED");
  }
  if (raw === "MEDIA_DECRYPT") {
    return formatErrorWithCode(tr("player.mediaDecryptFailed"), "MEDIA_DECRYPT");
  }
  const httpCode = /^(?:HTTP[_\s])(\d{3})\b/.exec(raw);
  if (httpCode) {
    const mapped = mediaHttpMessage(Number(httpCode[1]));
    if (mapped) return mapped;
  }
  if (raw.includes("NET_REDIRECT_CROSS_ORIGIN")) {
    return formatApiErrorReason("NET_REDIRECT_CROSS_ORIGIN");
  }
  if (raw.includes("NET_REDIRECT")) {
    return formatApiErrorReason("NET_REDIRECT");
  }
  if (raw === "NET_PROXY") {
    return formatApiErrorReason("NET_PROXY");
  }
  if (raw.includes("NET_TIMEOUT")) {
    return formatErrorWithCode(tr("player.mediaSourceTimedOutPossibleRegion"), "NET_TIMEOUT");
  }
  if (raw.includes("NET_DNS")) {
    return formatApiErrorReason("NET_DNS");
  }
  if (raw === "NET_TLS") {
    return formatApiErrorReason("NET_TLS");
  }
  return null;
}

export function flvErrorMessage(code?: string, status?: number): string {
  const fromProxy = classifyProxyMediaError(code);
  if (fromProxy) return fromProxy;
  if (typeof status === "number" && status !== 502) {
    const byStatus = mediaHttpMessage(status);
    if (byStatus) return byStatus;
  }
  if (code === "MEDIA_CODEC") {
    return formatErrorWithCode(tr("player.mediaCodecUnsupported"), "MEDIA_CODEC");
  }
  if (code === "MEDIA_DECODE") {
    return formatErrorWithCode(tr("player.videoDecodingErrorPleaseRetry"), "MEDIA_DECODE");
  }
  if (code === "MEDIA_TIMEOUT" || code === "NET_TIMEOUT") {
    return formatErrorWithCode(tr("player.mediaSourceTimedOutPossibleRegion"), "MEDIA_TIMEOUT");
  }
  return formatErrorWithCode(tr("player.videoNetworkErrorCheckLineOr"), "MEDIA_NET");
}

export function hlsErrorMessage(type: string, code?: number, details?: string, proxyError?: string): string {
  const fromProxy = classifyProxyMediaError(proxyError);
  if (fromProxy) return fromProxy;
  if (type === "networkError") {
    if (typeof code === "number" && code !== 502) {
      const byStatus = mediaHttpMessage(code);
      if (byStatus) return byStatus;
    }
    if (
      details === "manifestLoadTimeOut" ||
      details === "levelLoadTimeOut" ||
      details === "fragLoadTimeOut" ||
      details === "keyLoadTimeOut"
    ) {
      return formatErrorWithCode(tr("player.mediaSourceTimedOutPossibleRegion"), "MEDIA_TIMEOUT");
    }
    if (
      details === "manifestParsingError" ||
      details === "levelParsingError" ||
      details === "levelEmptyError"
    ) {
      return formatErrorWithCode(tr("player.playlistFormatInvalid"), "MEDIA_PLAYLIST_INVALID");
    }
    if (details === "keyLoadError") {
      return formatErrorWithCode(tr("player.mediaKeyLoadFailed"), "MEDIA_KEY_ERROR");
    }
    if (details === "fragLoadError") {
      return formatErrorWithCode(tr("player.mediaSegmentLoadFailed"), "MEDIA_SEG_NET");
    }
    return formatErrorWithCode(tr("player.videoNetworkErrorCheckLineOr"), "MEDIA_NET");
  }
  if (type === "mediaError") {
    if (details === "manifestIncompatibleCodecsError" || details === "bufferAddCodecError") {
      return formatErrorWithCode(tr("player.mediaCodecUnsupported"), "MEDIA_CODEC");
    }
    if (details === "fragDecryptError") {
      return formatErrorWithCode(tr("player.mediaDecryptFailed"), "MEDIA_DECRYPT");
    }
    return formatErrorWithCode(tr("player.videoDecodingErrorPleaseRetry"), "MEDIA_DECODE");
  }
  return formatErrorWithCode(tr("player.videoCannotBePlayedRightNow"), "MEDIA_ERR");
}
