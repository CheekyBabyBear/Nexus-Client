// Stream quality: what this device can decode, and which preset suits it.
// Eco is for Chromebooks and low-end laptops; Quality needs hardware decode of a modern codec.
// Every preset is 60 FPS (a 30 FPS frame alone waits up to 33 ms) and keeps the bitrate modest:
// the stream runs over TCP, where more data than the link carries turns straight into delay.
// The PC's stream gateway applies these numbers to the streamer: keep them in step with
// StreamPresets in host-agent/internal/gateway/lowlatency.go.

export const PRESETS = {
  eco:      { id: 'eco',      label: 'Eco',      width: 1280, height: 720,  fps: 60, bitrateKbps: 5000,  codecs: ['h264'] },
  balanced: { id: 'balanced', label: 'Balanced', width: 1920, height: 1080, fps: 60, bitrateKbps: 10000, codecs: ['hevc', 'h264'] },
  quality:  { id: 'quality',  label: 'Quality',  width: 2560, height: 1440, fps: 60, bitrateKbps: 20000, codecs: ['av1', 'hevc', 'h264'] },
};

const CODEC_MIME = {
  h264: ['video/H264', 'avc1.42E01F'],
  hevc: ['video/H265', 'hev1.1.6.L93.B0'],
  av1:  ['video/AV1',  'av01.0.08M.08'],
};

/** Probe one codec at a resolution/framerate. Returns {supported, smooth, powerEfficient}. */
async function probe(nav, codec, { width, height, fps, bitrateKbps }) {
  const [webrtcType, mseCodec] = CODEC_MIME[codec];
  const mc = nav.mediaCapabilities;
  if (!mc?.decodingInfo) return null;
  const video = { width, height, bitrate: bitrateKbps * 1000, framerate: fps };
  try {
    return await mc.decodingInfo({ type: 'webrtc', video: { ...video, contentType: webrtcType } });
  } catch {
    try { return await mc.decodingInfo({ type: 'media-source', video: { ...video, contentType: `video/mp4; codecs="${mseCodec}"` } }); }
    catch { return null; }
  }
}

/** What a WebRTC receiver in this browser can decode (RTCRtpReceiver is authoritative when present). */
function rtpCodecs(g) {
  const caps = g.RTCRtpReceiver?.getCapabilities?.('video');
  if (!caps) return null;
  const names = new Set(caps.codecs.map(c => c.mimeType.toLowerCase()));
  return { h264: names.has('video/h264'), hevc: names.has('video/h265'), av1: names.has('video/av1') };
}

export function deviceClass(nav = globalThis.navigator) {
  const ua = nav?.userAgent ?? '';
  const cores = nav?.hardwareConcurrency ?? 4;
  const mem = nav?.deviceMemory ?? 4; // Chromium only; GB, capped at 8
  const chromebook = /\bCrOS\b/.test(ua);
  const mobile = /Android|iPhone|iPad|Mobile/.test(ua);
  const low = cores <= 4 || mem <= 4;
  return { chromebook, mobile, low, cores, mem };
}

/**
 * Detect decodable codecs and recommend a preset. Always falls back to H.264, which every
 * WebRTC browser supports; HEVC/AV1 are used only when decode is smooth and power efficient.
 */
export async function detectStreamSupport(g = globalThis) {
  const nav = g.navigator;
  const rtp = rtpCodecs(g);
  const out = { codecs: {}, device: deviceClass(nav), webrtc: !!g.RTCPeerConnection };
  for (const codec of ['h264', 'hevc', 'av1']) {
    const base = await probe(nav, codec, PRESETS.balanced);
    const q = codec === 'h264' ? base : await probe(nav, codec, PRESETS.quality);
    const inRtp = rtp ? rtp[codec] : codec === 'h264';
    out.codecs[codec] = {
      supported: !!(inRtp && (base?.supported ?? codec === 'h264')),
      smooth1080: !!base?.smooth,
      smooth1440: !!q?.smooth,
      hardware: !!base?.powerEfficient,
    };
  }
  out.codecs.h264.supported = out.webrtc; // the baseline the stream always offers
  out.recommended = recommendPreset(out);
  return out;
}

export function recommendPreset({ codecs, device }) {
  if (device.chromebook || device.mobile || device.low) return 'eco';
  const modern = ['av1', 'hevc'].some(c => codecs[c]?.supported && codecs[c]?.hardware && codecs[c]?.smooth1440);
  if (modern && device.cores >= 8) return 'quality';
  if (codecs.h264?.smooth1080 || codecs.hevc?.smooth1080) return 'balanced';
  return 'eco';
}

/** The codec to request for a preset: the first one in its list the device decodes well, else H.264. */
export function pickCodec(presetId, support) {
  const p = PRESETS[presetId] ?? PRESETS.balanced;
  for (const c of p.codecs) {
    const s = support?.codecs?.[c];
    if (c === 'h264') return 'h264';
    if (s?.supported && s.hardware) return c;
  }
  return 'h264';
}

/** Settings sent to the streamer for a preset, adjusted to this device. */
export function streamSettings(presetId, support, screen = globalThis.screen) {
  const p = PRESETS[presetId] ?? PRESETS.balanced;
  const sw = screen?.width ? Math.round(screen.width * (globalThis.devicePixelRatio || 1)) : p.width;
  const scale = Math.min(1, sw / p.width); // never stream more pixels than the display has
  const width = Math.max(1280, Math.round((p.width * scale) / 16) * 16);
  const height = Math.round((width * 9) / 16 / 2) * 2;
  return { preset: p.id, codec: pickCodec(p.id, support), width, height, fps: p.fps, bitrateKbps: Math.round(p.bitrateKbps * (width / p.width) ** 1.5) };
}

const KEY = 'nexus.streamPreset';
export function savedPreset() { try { return localStorage.getItem(KEY); } catch { return null; } }
export function savePreset(id) { try { localStorage.setItem(KEY, id); } catch { /* private mode */ } }
