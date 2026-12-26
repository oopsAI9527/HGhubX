/**
 * Pure TypeScript HTTP-FLV demuxer + ISO BMFF (fMP4) remuxer for live MSE/MMS playback.
 *
 * Supports:
 * - Video: H.264 / AVC (FLV CodecID 7, Enhanced FLV `avc1`) and H.265 / HEVC
 *   (legacy FLV CodecID 12 and Enhanced FLV `hvc1`).
 * - Audio: AAC (FLV SoundFormat 10, AudioSpecificConfig + raw AAC frames).
 * - Separate video and audio init/media segments so MSE/MMS SourceBuffers stay
 *   clean on Chromium (WebView2/Android/ArkWeb) and WebKit (macOS/iOS MMS).
 */

export interface FlvTrackInit {
  kind: "video" | "audio";
  mime: string;
  codec: string;
  initSegment: Uint8Array;
  width?: number;
  height?: number;
}

export interface FlvMediaSegment {
  kind: "video" | "audio";
  data: Uint8Array;
  isKeyframe: boolean;
}

export interface FlvRemuxerCallbacks {
  onTrackInit: (init: FlvTrackInit) => void;
  onMediaSegment: (seg: FlvMediaSegment) => void;
  onError: (code: string) => void;
}

interface VideoSample {
  data: Uint8Array;
  dts: number;
  cts: number;
  duration: number;
  isKeyframe: boolean;
}

interface AudioSample {
  data: Uint8Array;
  dts: number;
  duration: number;
}

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
] as const;

const VIDEO_TIMESCALE = 1000;
const DEFAULT_VIDEO_FRAME_MS = 33;
const AAC_SAMPLES_PER_FRAME = 1024;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_FLV_TAG_BYTES = 8 * 1024 * 1024;

function readU24BE(buf: Uint8Array, off: number): number {
  return (buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2];
}

function readI24BE(buf: Uint8Array, off: number): number {
  const v = readU24BE(buf, off);
  return v >= 0x800000 ? v - 0x1000000 : v;
}

function readU32BE(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function writeU16BE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = (val >>> 8) & 0xff;
  buf[off + 1] = val & 0xff;
}

function writeU32BE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

function writeI32BE(buf: Uint8Array, off: number, val: number): void {
  writeU32BE(buf, off, val | 0);
}

function writeU64BE(buf: Uint8Array, off: number, val: number): void {
  const hi = Math.floor(val / 0x100000000);
  const lo = val >>> 0;
  writeU32BE(buf, off, hi);
  writeU32BE(buf, off + 4, lo);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  let size = 8;
  for (const p of payloads) size += p.byteLength;
  const out = new Uint8Array(size);
  writeU32BE(out, 0, size);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let pos = 8;
  for (const p of payloads) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...payloads: Uint8Array[]): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...payloads);
}

function toHex2(n: number): string {
  return (n & 0xff).toString(16).padStart(2, "0");
}

function reverseBits8(b: number): number {
  let x = b & 0xff;
  x = ((x & 0xf0) >> 4) | ((x & 0x0f) << 4);
  x = ((x & 0xcc) >> 2) | ((x & 0x33) << 2);
  x = ((x & 0xaa) >> 1) | ((x & 0x55) << 1);
  return x;
}

export function parseAvcCodecString(avcC: Uint8Array): string {
  if (avcC.byteLength < 4) return "avc1.42e01e";
  return `avc1.${toHex2(avcC[1])}${toHex2(avcC[2])}${toHex2(avcC[3])}`;
}

/** Extract coded display dimensions from the first SPS inside an AVCDecoderConfigurationRecord. */
export function parseAvcDimensions(avcC: Uint8Array): { width: number; height: number } | null {
  if (avcC.byteLength < 9) return null;
  const numSps = avcC[5] & 0x1f;
  if (numSps === 0) return null;
  const spsLen = (avcC[6] << 8) | avcC[7];
  if (spsLen < 4 || 8 + spsLen > avcC.byteLength) return null;
  // Strip emulation prevention bytes (0x00 0x00 0x03 -> 0x00 0x00) after 1-byte NAL header.
  const rbsp: number[] = [];
  for (let i = 9; i < 8 + spsLen; i += 1) {
    if (i >= 11 && avcC[i] === 0x03 && avcC[i - 1] === 0x00 && avcC[i - 2] === 0x00) continue;
    rbsp.push(avcC[i]);
  }
  let bitPos = 0;
  const totalBits = rbsp.length * 8;
  const readBits = (n: number): number => {
    if (bitPos + n > totalBits) throw new RangeError("eof");
    let v = 0;
    for (let i = 0; i < n; i += 1) {
      v = (v << 1) | ((rbsp[bitPos >> 3] >> (7 - (bitPos & 7))) & 1);
      bitPos += 1;
    }
    return v >>> 0;
  };
  const readUE = (): number => {
    let zeros = 0;
    while (bitPos < totalBits && readBits(1) === 0) {
      zeros += 1;
      if (zeros > 31) throw new RangeError("ue");
    }
    return zeros === 0 ? 0 : ((1 << zeros) - 1 + readBits(zeros)) >>> 0;
  };
  const readSE = (): number => {
    const code = readUE();
    const mag = (code + 1) >>> 1;
    return (code & 1) !== 0 ? mag : -mag;
  };
  try {
    const profileIdc = readBits(8);
    readBits(8); // constraint flags
    readBits(8); // level_idc
    readUE(); // seq_parameter_set_id
    let chromaFormatIdc = 1;
    if (
      profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 244
      || profileIdc === 44 || profileIdc === 83 || profileIdc === 86 || profileIdc === 118
      || profileIdc === 128 || profileIdc === 138 || profileIdc === 139 || profileIdc === 134
    ) {
      chromaFormatIdc = readUE();
      if (chromaFormatIdc === 3) readBits(1); // separate_colour_plane_flag
      readUE(); // bit_depth_luma_minus8
      readUE(); // bit_depth_chroma_minus8
      readBits(1); // qpprime_y_zero_transform_bypass_flag
      if (readBits(1) === 1) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i += 1) {
          if (readBits(1) === 1) {
            const listSize = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < listSize; j += 1) {
              if (nextScale !== 0) {
                nextScale = (lastScale + readSE() + 256) % 256;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }
    readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = readUE();
    if (picOrderCntType === 0) {
      readUE();
    } else if (picOrderCntType === 1) {
      readBits(1);
      readSE();
      readSE();
      const numRef = readUE();
      for (let i = 0; i < numRef; i += 1) readSE();
    }
    readUE(); // max_num_ref_frames
    readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbs = readUE() + 1;
    const picHeightInMapUnits = readUE() + 1;
    const frameMbsOnly = readBits(1);
    if (frameMbsOnly === 0) readBits(1); // mb_adaptive_frame_field_flag
    readBits(1); // direct_8x8_inference_flag
    let cropL = 0;
    let cropR = 0;
    let cropT = 0;
    let cropB = 0;
    if (readBits(1) === 1) {
      cropL = readUE();
      cropR = readUE();
      cropT = readUE();
      cropB = readUE();
    }
    const cropUnitX = chromaFormatIdc === 0 ? 1 : chromaFormatIdc === 3 ? 1 : 2;
    const cropUnitY = (chromaFormatIdc === 0 ? 1 : chromaFormatIdc === 1 ? 2 : 1) * (2 - frameMbsOnly);
    const width = picWidthInMbs * 16 - (cropL + cropR) * cropUnitX;
    const height = (2 - frameMbsOnly) * picHeightInMapUnits * 16 - (cropT + cropB) * cropUnitY;
    if (width >= 16 && height >= 16 && width <= 8192 && height <= 8192) {
      return { width, height };
    }
    return null;
  } catch {
    return null;
  }
}

export function parseHevcCodecString(hvcC: Uint8Array): string {
  if (hvcC.byteLength < 13) return "hvc1.1.6.L93.B0";
  const profileSpace = (hvcC[1] >> 6) & 0x03;
  const tierFlag = (hvcC[1] >> 5) & 0x01;
  const profileIdc = hvcC[1] & 0x1f;
  const spaceStr = profileSpace === 1 ? "A" : profileSpace === 2 ? "B" : profileSpace === 3 ? "C" : "";
  const compat =
    ((reverseBits8(hvcC[5]) << 24) |
      (reverseBits8(hvcC[4]) << 16) |
      (reverseBits8(hvcC[3]) << 8) |
      reverseBits8(hvcC[2])) >>>
    0;
  const tierStr = tierFlag ? "H" : "L";
  const levelIdc = hvcC[12];
  let end = 11;
  while (end >= 6 && hvcC[end] === 0) end--;
  let constraints = "";
  for (let i = 6; i <= end; i++) {
    constraints += `.${hvcC[i].toString(16).toUpperCase()}`;
  }
  return `hvc1.${spaceStr}${profileIdc}.${compat.toString(16).toUpperCase()}.${tierStr}${levelIdc}${constraints}`;
}

export interface AacConfigInfo {
  audioObjectType: number;
  sampleRate: number;
  channelCount: number;
  codec: string;
  configBytes: Uint8Array;
}

export function parseAacAudioSpecificConfig(asc: Uint8Array): AacConfigInfo {
  if (asc.byteLength < 2) {
    return {
      audioObjectType: 2,
      sampleRate: 44100,
      channelCount: 2,
      codec: "mp4a.40.2",
      configBytes: asc.slice(),
    };
  }
  let aot = (asc[0] >> 3) & 0x1f;
  let freqIdx = ((asc[0] & 0x07) << 1) | ((asc[1] >> 7) & 0x01);
  let channelConfig = (asc[1] >> 3) & 0x0f;
  let sampleRate = freqIdx < AAC_SAMPLE_RATES.length ? AAC_SAMPLE_RATES[freqIdx] : 44100;
  if (freqIdx === 15 && asc.byteLength >= 5) {
    sampleRate =
      (((asc[1] & 0x7f) << 17) | (asc[2] << 9) | (asc[3] << 1) | ((asc[4] >> 7) & 0x01)) >>> 0;
    channelConfig = (asc[4] >> 3) & 0x0f;
  }
  if (aot === 0) aot = 2;
  const channelCount = channelConfig === 7 ? 8 : channelConfig > 0 ? channelConfig : 2;
  const codec = `mp4a.40.${aot}`;
  return {
    audioObjectType: aot,
    sampleRate: sampleRate > 0 ? sampleRate : 44100,
    channelCount,
    codec,
    configBytes: asc.slice(),
  };
}

function buildEsdsBox(asc: Uint8Array): Uint8Array {
  const ascLen = asc.byteLength;
  const decSpecificInfo = new Uint8Array(2 + ascLen);
  decSpecificInfo[0] = 0x05; // DecoderSpecificInfoTag
  decSpecificInfo[1] = ascLen;
  decSpecificInfo.set(asc, 2);

  const decConfigPayloadLen = 13 + decSpecificInfo.byteLength;
  const decConfig = new Uint8Array(2 + decConfigPayloadLen);
  decConfig[0] = 0x04; // DecoderConfigDescriptorTag
  decConfig[1] = decConfigPayloadLen;
  decConfig[2] = 0x40; // Audio ISO/IEC 14496-3 (MPEG-4 Audio)
  decConfig[3] = 0x15; // streamType=5 (audio), upstream=0, reserved=1
  // bufferSizeDB (3 bytes) + maxBitrate (4 bytes) + avgBitrate (4 bytes)
  writeU32BE(decConfig, 7, 128000);
  writeU32BE(decConfig, 11, 128000);
  decConfig.set(decSpecificInfo, 15);

  const slConfig = new Uint8Array([0x06, 0x01, 0x02]);
  const esPayloadLen = 3 + decConfig.byteLength + slConfig.byteLength;
  const esDesc = new Uint8Array(2 + esPayloadLen);
  esDesc[0] = 0x03; // ES_DescrTag
  esDesc[1] = esPayloadLen;
  writeU16BE(esDesc, 2, 1); // ES_ID
  esDesc[4] = 0x00;
  esDesc.set(decConfig, 5);
  esDesc.set(slConfig, 5 + decConfig.byteLength);

  return fullBox("esds", 0, 0, esDesc);
}

function buildFtyp(brand: string): Uint8Array {
  const body = new Uint8Array(24);
  body.set([0x69, 0x73, 0x6f, 0x6d], 0); // isom
  writeU32BE(body, 4, 512);
  body.set([0x69, 0x73, 0x6f, 0x6d], 8); // isom
  body.set([0x69, 0x73, 0x6f, 0x32], 12); // iso2
  for (let i = 0; i < 4; i++) body[16 + i] = brand.charCodeAt(i);
  body.set([0x6d, 0x70, 0x34, 0x31], 20); // mp41
  return box("ftyp", body);
}

function buildMvhd(timescale: number): Uint8Array {
  const b = new Uint8Array(96);
  writeU32BE(b, 8, timescale);
  writeU32BE(b, 12, 0); // duration = 0 (fragmented / live)
  writeU32BE(b, 16, 0x00010000); // rate 1.0
  writeU16BE(b, 20, 0x0100); // volume 1.0
  // identity matrix
  writeU32BE(b, 32, 0x00010000);
  writeU32BE(b, 48, 0x00010000);
  writeU32BE(b, 64, 0x40000000);
  writeU32BE(b, 92, 2); // next_track_ID
  return fullBox("mvhd", 0, 0, b);
}

function buildTkhd(trackId: number, width: number, height: number, isAudio: boolean): Uint8Array {
  const b = new Uint8Array(80);
  writeU32BE(b, 8, trackId);
  writeU16BE(b, 32, isAudio ? 0x0100 : 0); // volume
  // identity matrix
  writeU32BE(b, 36, 0x00010000);
  writeU32BE(b, 52, 0x00010000);
  writeU32BE(b, 68, 0x40000000);
  writeU32BE(b, 72, (width & 0xffff) << 16);
  writeU32BE(b, 76, (height & 0xffff) << 16);
  return fullBox("tkhd", 0, 0x000003, b);
}

function buildMdhd(timescale: number): Uint8Array {
  const b = new Uint8Array(20);
  writeU32BE(b, 8, timescale);
  writeU32BE(b, 12, 0);
  writeU16BE(b, 16, 0x55c4); // und
  return fullBox("mdhd", 0, 0, b);
}

function buildHdlr(handlerType: "vide" | "soun", name: string): Uint8Array {
  const nameBytes = new Uint8Array(name.length + 1);
  for (let i = 0; i < name.length; i++) nameBytes[i] = name.charCodeAt(i);
  const b = new Uint8Array(20 + nameBytes.length);
  for (let i = 0; i < 4; i++) b[4 + i] = handlerType.charCodeAt(i);
  b.set(nameBytes, 20);
  return fullBox("hdlr", 0, 0, b);
}

function buildDinf(): Uint8Array {
  const urlBox = fullBox("url ", 0, 0x000001);
  const count = new Uint8Array(4);
  writeU32BE(count, 0, 1);
  return box("dinf", fullBox("dref", 0, 0, count, urlBox));
}

function buildEmptyStbl(sampleEntry: Uint8Array): Uint8Array {
  const stsdCount = new Uint8Array(4);
  writeU32BE(stsdCount, 0, 1);
  const stsd = fullBox("stsd", 0, 0, stsdCount, sampleEntry);
  const zero4 = new Uint8Array(4);
  const zero8 = new Uint8Array(8);
  return box(
    "stbl",
    stsd,
    fullBox("stts", 0, 0, zero4),
    fullBox("stsc", 0, 0, zero4),
    fullBox("stsz", 0, 0, zero8),
    fullBox("stco", 0, 0, zero4),
  );
}

function buildMvex(trackId: number): Uint8Array {
  const trexBody = new Uint8Array(20);
  writeU32BE(trexBody, 0, trackId);
  writeU32BE(trexBody, 4, 1); // default_sample_description_index
  return box("mvex", fullBox("trex", 0, 0, trexBody));
}

function buildVideoInitSegment(
  sampleType: "avc1" | "hvc1",
  configBoxType: "avcC" | "hvcC",
  configBytes: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const entryHead = new Uint8Array(78);
  writeU16BE(entryHead, 6, 1); // data_reference_index
  writeU16BE(entryHead, 24, width);
  writeU16BE(entryHead, 26, height);
  writeU32BE(entryHead, 28, 0x00480000); // horizresolution 72 dpi
  writeU32BE(entryHead, 32, 0x00480000); // vertresolution 72 dpi
  writeU16BE(entryHead, 40, 1); // frame_count
  writeU16BE(entryHead, 74, 0x0018); // depth 24
  writeU16BE(entryHead, 76, 0xffff); // pre_defined -1
  const sampleEntry = box(sampleType, entryHead, box(configBoxType, configBytes));

  const vmhd = fullBox("vmhd", 0, 1, new Uint8Array(8));
  const minf = box("minf", vmhd, buildDinf(), buildEmptyStbl(sampleEntry));
  const mdia = box("mdia", buildMdhd(VIDEO_TIMESCALE), buildHdlr("vide", "VideoHandler"), minf);
  const trak = box("trak", buildTkhd(1, width, height, false), mdia);
  const moov = box("moov", buildMvhd(VIDEO_TIMESCALE), trak, buildMvex(1));
  return concatBytes(buildFtyp(sampleType), moov);
}

function buildAudioInitSegment(aac: AacConfigInfo): Uint8Array {
  const entryHead = new Uint8Array(28);
  writeU16BE(entryHead, 6, 1); // data_reference_index
  writeU16BE(entryHead, 16, aac.channelCount);
  writeU16BE(entryHead, 18, 16); // sampleSize
  writeU32BE(entryHead, 24, (aac.sampleRate & 0xffff) << 16);
  const sampleEntry = box("mp4a", entryHead, buildEsdsBox(aac.configBytes));

  const smhd = fullBox("smhd", 0, 0, new Uint8Array(4));
  const minf = box("minf", smhd, buildDinf(), buildEmptyStbl(sampleEntry));
  const mdia = box("mdia", buildMdhd(aac.sampleRate), buildHdlr("soun", "SoundHandler"), minf);
  const trak = box("trak", buildTkhd(1, 0, 0, true), mdia);
  const moov = box("moov", buildMvhd(aac.sampleRate), trak, buildMvex(1));
  return concatBytes(buildFtyp("mp41"), moov);
}

function buildVideoFragment(seqNum: number, samples: VideoSample[]): Uint8Array {
  const mfhdBody = new Uint8Array(4);
  writeU32BE(mfhdBody, 0, seqNum);
  const mfhd = fullBox("mfhd", 0, 0, mfhdBody);

  const tfhdBody = new Uint8Array(4);
  writeU32BE(tfhdBody, 0, 1);
  const tfhd = fullBox("tfhd", 0, 0x020000, tfhdBody);

  const tfdtBody = new Uint8Array(8);
  writeU64BE(tfdtBody, 0, Math.max(0, samples[0].dts));
  const tfdt = fullBox("tfdt", 1, 0, tfdtBody);

  // trun version 1 (signed CTS), flags = data-offset | duration | size | flags | cts = 0x000F01
  const trunBody = new Uint8Array(8 + samples.length * 16);
  writeU32BE(trunBody, 0, samples.length);
  // data_offset at offset 4 will be patched once moof size is known
  let mdatPayloadSize = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const base = 8 + i * 16;
    writeU32BE(trunBody, base, Math.max(1, s.duration));
    writeU32BE(trunBody, base + 4, s.data.byteLength);
    writeU32BE(trunBody, base + 8, s.isKeyframe ? 0x02000000 : 0x01010000);
    writeI32BE(trunBody, base + 12, s.cts);
    mdatPayloadSize += s.data.byteLength;
  }
  const trun = fullBox("trun", 1, 0x000f01, trunBody);
  const traf = box("traf", tfhd, tfdt, trun);
  const moof = box("moof", mfhd, traf);

  // Patch trun data_offset inside moof: moof(8) + mfhd(16) + traf(8) + tfhd(16) + tfdt(20) + trun_head(12) + sample_count(4) = 84
  const dataOffsetPos = 8 + mfhd.byteLength + 8 + tfhd.byteLength + tfdt.byteLength + 12 + 4;
  writeU32BE(moof, dataOffsetPos, moof.byteLength + 8);

  const mdat = new Uint8Array(8 + mdatPayloadSize);
  writeU32BE(mdat, 0, mdat.byteLength);
  mdat[4] = 0x6d; // m
  mdat[5] = 0x64; // d
  mdat[6] = 0x61; // a
  mdat[7] = 0x74; // t
  let pos = 8;
  for (const s of samples) {
    mdat.set(s.data, pos);
    pos += s.data.byteLength;
  }
  return concatBytes(moof, mdat);
}

function buildAudioFragment(seqNum: number, samples: AudioSample[]): Uint8Array {
  const mfhdBody = new Uint8Array(4);
  writeU32BE(mfhdBody, 0, seqNum);
  const mfhd = fullBox("mfhd", 0, 0, mfhdBody);

  const tfhdBody = new Uint8Array(4);
  writeU32BE(tfhdBody, 0, 1);
  const tfhd = fullBox("tfhd", 0, 0x020000, tfhdBody);

  const tfdtBody = new Uint8Array(8);
  writeU64BE(tfdtBody, 0, Math.max(0, samples[0].dts));
  const tfdt = fullBox("tfdt", 1, 0, tfdtBody);

  // trun version 0, flags = data-offset | duration | size = 0x000301
  const trunBody = new Uint8Array(8 + samples.length * 8);
  writeU32BE(trunBody, 0, samples.length);
  let mdatPayloadSize = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const base = 8 + i * 8;
    writeU32BE(trunBody, base, Math.max(1, s.duration));
    writeU32BE(trunBody, base + 4, s.data.byteLength);
    mdatPayloadSize += s.data.byteLength;
  }
  const trun = fullBox("trun", 0, 0x000301, trunBody);
  const traf = box("traf", tfhd, tfdt, trun);
  const moof = box("moof", mfhd, traf);

  const dataOffsetPos = 8 + mfhd.byteLength + 8 + tfhd.byteLength + tfdt.byteLength + 12 + 4;
  writeU32BE(moof, dataOffsetPos, moof.byteLength + 8);

  const mdat = new Uint8Array(8 + mdatPayloadSize);
  writeU32BE(mdat, 0, mdat.byteLength);
  mdat[4] = 0x6d;
  mdat[5] = 0x64;
  mdat[6] = 0x61;
  mdat[7] = 0x74;
  let pos = 8;
  for (const s of samples) {
    mdat.set(s.data, pos);
    pos += s.data.byteLength;
  }
  return concatBytes(moof, mdat);
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class FlvRemuxer {
  private readonly cb: FlvRemuxerCallbacks;
  private buf = new Uint8Array(0);
  private offset = 0;
  private headerParsed = false;
  private headerHasVideo = false;
  private audioDroppedAwaitingVideo = 0;
  private failed = false;

  private dtsBase: number | null = null;
  private rawTsOffset = 0;
  private lastRawTs: number | null = null;

  private videoConfig: Uint8Array | null = null;
  private videoSampleType: "avc1" | "hvc1" = "avc1";
  private videoInitSent = false;
  private videoSeqNum = 1;
  private pendingVideo: VideoSample | null = null;
  private videoQueue: VideoSample[] = [];
  private lastVideoDuration = DEFAULT_VIDEO_FRAME_MS;
  private waitingForKeyframe = true;

  private audioConfig: AacConfigInfo | null = null;
  private audioInitSent = false;
  private audioSeqNum = 1;
  private audioNextDts: number | null = null;
  private audioQueue: AudioSample[] = [];

  constructor(cb: FlvRemuxerCallbacks) {
    this.cb = cb;
  }

  push(chunk: Uint8Array): void {
    if (this.failed || chunk.byteLength === 0) return;

    const remaining = this.buf.byteLength - this.offset;
    if (remaining + chunk.byteLength > MAX_BUFFER_BYTES) {
      this.fail("MEDIA_DECODE");
      return;
    }
    const next = new Uint8Array(remaining + chunk.byteLength);
    if (remaining > 0) next.set(this.buf.subarray(this.offset), 0);
    next.set(chunk, remaining);
    this.buf = next;
    this.offset = 0;

    if (!this.headerParsed) {
      if (this.buf.byteLength < 13) return;
      if (this.buf[0] !== 0x46 || this.buf[1] !== 0x4c || this.buf[2] !== 0x56) {
        this.fail("MEDIA_DECODE");
        return;
      }
      const dataOffset = readU32BE(this.buf, 5);
      if (dataOffset < 9 || dataOffset > 1024) {
        this.fail("MEDIA_DECODE");
        return;
      }
      if (this.buf.byteLength < dataOffset + 4) return;
      this.headerHasVideo = (this.buf[4] & 0x01) !== 0;
      this.offset = dataOffset + 4; // skip FLV header + PreviousTagSize0
      this.headerParsed = true;
    }

    while (!this.failed) {
      const avail = this.buf.byteLength - this.offset;
      if (avail < 11) break;
      const tagType = this.buf[this.offset] & 0x1f;
      const dataSize = readU24BE(this.buf, this.offset + 1);
      if (dataSize > MAX_FLV_TAG_BYTES) {
        this.fail("MEDIA_DECODE");
        return;
      }
      const totalTagBytes = 11 + dataSize + 4;
      if (avail < totalTagBytes) break;

      const tsLower = readU24BE(this.buf, this.offset + 4);
      const tsExt = this.buf[this.offset + 7];
      const timestamp = ((tsExt << 24) | tsLower) >>> 0;
      const payload = this.buf.subarray(this.offset + 11, this.offset + 11 + dataSize);
      this.offset += totalTagBytes;

      if (tagType === 9) {
        this.handleVideoTag(payload, timestamp);
      } else if (tagType === 8) {
        this.handleAudioTag(payload, timestamp);
      }
    }

    this.flushFragments(false);

    if (this.offset > 0) {
      this.buf = this.offset >= this.buf.byteLength ? new Uint8Array(0) : this.buf.slice(this.offset);
      this.offset = 0;
    }
  }

  flush(): void {
    if (this.failed) return;
    if (this.pendingVideo) {
      this.videoQueue.push(this.pendingVideo);
      this.pendingVideo = null;
    }
    this.flushFragments(true);
  }

  reset(): void {
    this.buf = new Uint8Array(0);
    this.offset = 0;
    this.headerParsed = false;
    this.headerHasVideo = false;
    this.audioDroppedAwaitingVideo = 0;
    this.failed = false;
    this.dtsBase = null;
    this.rawTsOffset = 0;
    this.lastRawTs = null;
    this.videoConfig = null;
    this.videoInitSent = false;
    this.videoSeqNum = 1;
    this.pendingVideo = null;
    this.videoQueue = [];
    this.lastVideoDuration = DEFAULT_VIDEO_FRAME_MS;
    this.waitingForKeyframe = true;
    this.audioConfig = null;
    this.audioInitSent = false;
    this.audioSeqNum = 1;
    this.audioNextDts = null;
    this.audioQueue = [];
  }

  private fail(code: string): void {
    if (this.failed) return;
    this.failed = true;
    this.cb.onError(code);
  }

  private normalizeDts(rawTsMs: number): number {
    if (this.lastRawTs !== null) {
      const diff = rawTsMs - this.lastRawTs;
      if (diff < -0x80000000) {
        // Unsigned 32-bit FLV timestamp wrapped around 2^32 (~49.7 days).
        this.rawTsOffset += 0x100000000;
      } else if (diff < -5000) {
        // Live encoder restarted or relay jumped backward significantly; keep DTS monotonic.
        this.rawTsOffset += (this.lastRawTs - rawTsMs) + this.lastVideoDuration;
      }
    }
    this.lastRawTs = rawTsMs;
    const unwrapped = rawTsMs + this.rawTsOffset;
    if (this.dtsBase === null) {
      this.dtsBase = unwrapped;
    }
    const delta = unwrapped - this.dtsBase;
    return delta >= 0 ? delta : 0;
  }

  private handleVideoTag(payload: Uint8Array, timestampMs: number): void {
    if (payload.byteLength < 2) return;
    const b0 = payload[0];
    const isExHeader = (b0 & 0x80) !== 0;

    if (isExHeader) {
      if (payload.byteLength < 5) return;
      const frameType = (b0 >> 4) & 0x07;
      const packetType = b0 & 0x0f;
      const fourcc = String.fromCharCode(payload[1], payload[2], payload[3], payload[4]);
      if (fourcc !== "hvc1" && fourcc !== "avc1") return;
      const sampleType: "avc1" | "hvc1" = fourcc === "hvc1" ? "hvc1" : "avc1";
      if (packetType === 0) {
        this.handleVideoConfig(sampleType, payload.subarray(5));
      } else if (packetType === 1 && payload.byteLength > 8) {
        const cts = readI24BE(payload, 5);
        this.handleVideoFrame(payload.subarray(8), timestampMs, cts, frameType === 1);
      } else if (packetType === 3 && payload.byteLength > 5) {
        this.handleVideoFrame(payload.subarray(5), timestampMs, 0, frameType === 1);
      }
      return;
    }

    const frameType = (b0 >> 4) & 0x0f;
    const codecId = b0 & 0x0f;
    if (codecId !== 7 && codecId !== 12) return;
    if (payload.byteLength < 5) return;

    const sampleType: "avc1" | "hvc1" = codecId === 12 ? "hvc1" : "avc1";
    const packetType = payload[1];
    const cts = readI24BE(payload, 2);
    const body = payload.subarray(5);

    if (packetType === 0) {
      this.handleVideoConfig(sampleType, body);
    } else if (packetType === 1 && body.byteLength > 0) {
      this.handleVideoFrame(body, timestampMs, cts, frameType === 1);
    }
  }

  private handleVideoConfig(sampleType: "avc1" | "hvc1", configBytes: Uint8Array): void {
    if (configBytes.byteLength < 4) return;
    if (this.videoInitSent && this.videoSampleType === sampleType && bytesEqual(this.videoConfig, configBytes)) {
      return;
    }
    this.videoSampleType = sampleType;
    this.videoConfig = configBytes.slice();
    const codec = sampleType === "hvc1" ? parseHevcCodecString(configBytes) : parseAvcCodecString(configBytes);
    const configBoxType = sampleType === "hvc1" ? "hvcC" : "avcC";
    const dims = sampleType === "avc1" ? parseAvcDimensions(configBytes) : null;
    const width = dims?.width ?? 1280;
    const height = dims?.height ?? 720;
    const initSegment = buildVideoInitSegment(sampleType, configBoxType, this.videoConfig, width, height);
    this.videoInitSent = true;
    this.waitingForKeyframe = true;
    this.cb.onTrackInit({
      kind: "video",
      mime: `video/mp4; codecs="${codec}"`,
      codec,
      initSegment,
      width,
      height,
    });
  }

  private handleVideoFrame(naluData: Uint8Array, timestampMs: number, cts: number, isKeyframe: boolean): void {
    if (!this.videoInitSent) return;
    if (this.waitingForKeyframe) {
      if (!isKeyframe) return;
      this.waitingForKeyframe = false;
    }
    const dts = this.normalizeDts(timestampMs);
    const sample: VideoSample = {
      data: naluData.slice(),
      dts,
      cts,
      duration: this.lastVideoDuration,
      isKeyframe,
    };
    if (this.pendingVideo) {
      const delta = dts - this.pendingVideo.dts;
      const dur = delta > 0 && delta < 2000 ? delta : this.lastVideoDuration;
      this.pendingVideo.duration = dur;
      this.lastVideoDuration = dur;
      this.videoQueue.push(this.pendingVideo);
    }
    this.pendingVideo = sample;
  }

  private handleAudioTag(payload: Uint8Array, timestampMs: number): void {
    if (payload.byteLength < 2) return;
    const soundFormat = (payload[0] >> 4) & 0x0f;
    if (soundFormat !== 10) return; // AAC only
    const aacPacketType = payload[1];
    const body = payload.subarray(2);

    if (aacPacketType === 0) {
      if (body.byteLength < 2) return;
      if (this.audioInitSent && bytesEqual(this.audioConfig?.configBytes ?? null, body)) {
        return;
      }
      const info = parseAacAudioSpecificConfig(body);
      this.audioConfig = info;
      this.audioInitSent = true;
      const initSegment = buildAudioInitSegment(info);
      this.cb.onTrackInit({
        kind: "audio",
        mime: `audio/mp4; codecs="${info.codec}"`,
        codec: info.codec,
        initSegment,
      });
      return;
    }

    if (aacPacketType === 1 && this.audioInitSent && this.audioConfig && body.byteLength > 0) {
      // Wait for first video keyframe when video is present (even if audio arrives before video seq header)
      // so A/V start aligned at 0. Fall back to audio-only if header claims video but none arrives after 60 frames.
      if (this.waitingForKeyframe && (this.videoInitSent || this.headerHasVideo)) {
        if (!this.videoInitSent) {
          this.audioDroppedAwaitingVideo += 1;
          if (this.audioDroppedAwaitingVideo > 60) {
            this.headerHasVideo = false;
          } else {
            return;
          }
        } else {
          return;
        }
      }
      const tsMs = this.normalizeDts(timestampMs);
      const expectedDts = Math.round((tsMs * this.audioConfig.sampleRate) / 1000);
      if (this.audioNextDts === null) {
        this.audioNextDts = expectedDts;
      } else {
        // Re-sync if drift exceeds 120ms to tolerate live discontinuities.
        const driftSamples = Math.abs(expectedDts - this.audioNextDts);
        if (driftSamples > Math.round(this.audioConfig.sampleRate * 0.12)) {
          this.audioNextDts = expectedDts;
        }
      }
      this.audioQueue.push({
        data: body.slice(),
        dts: this.audioNextDts,
        duration: AAC_SAMPLES_PER_FRAME,
      });
      this.audioNextDts += AAC_SAMPLES_PER_FRAME;
    }
  }

  private flushFragments(force: boolean): void {
    if (this.videoQueue.length > 0 && (force || this.videoQueue.length >= 1)) {
      const samples = this.videoQueue;
      this.videoQueue = [];
      const data = buildVideoFragment(this.videoSeqNum++, samples);
      this.cb.onMediaSegment({
        kind: "video",
        data,
        isKeyframe: samples.some(s => s.isKeyframe),
      });
    }
    if (this.audioQueue.length > 0 && (force || this.audioQueue.length >= 4)) {
      const samples = this.audioQueue;
      this.audioQueue = [];
      const data = buildAudioFragment(this.audioSeqNum++, samples);
      this.cb.onMediaSegment({
        kind: "audio",
        data,
        isKeyframe: true,
      });
    }
  }
}
