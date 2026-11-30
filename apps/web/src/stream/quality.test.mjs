// node --test apps/web/src/stream/quality.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectStreamSupport, recommendPreset, pickCodec, streamSettings } from './quality.js';

function fakeGlobal({ ua = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130', cores = 12, mem = 8, rtp = ['video/H264', 'video/AV1', 'video/H265'], decode = {} } = {}) {
  return {
    RTCPeerConnection: function () {},
    RTCRtpReceiver: { getCapabilities: () => ({ codecs: rtp.map(mimeType => ({ mimeType })) }) },
    navigator: {
      userAgent: ua, hardwareConcurrency: cores, deviceMemory: mem,
      mediaCapabilities: { decodingInfo: async ({ video }) => {
        const codec = video.contentType.includes('AV1') ? 'av1' : video.contentType.includes('H265') ? 'hevc' : 'h264';
        const d = decode[codec] ?? { supported: true, smooth: true, powerEfficient: true };
        return { ...d, smooth: d.smooth && (video.height <= 1080 || d.smooth1440 !== false) };
      } },
    },
  };
}

test('a strong desktop with hardware AV1 gets Quality and AV1', async () => {
  const s = await detectStreamSupport(fakeGlobal());
  assert.equal(s.recommended, 'quality');
  assert.equal(pickCodec('quality', s), 'av1');
});

test('a Chromebook gets Eco and H.264', async () => {
  const s = await detectStreamSupport(fakeGlobal({ ua: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/130', cores: 4, mem: 4 }));
  assert.equal(s.recommended, 'eco');
  assert.equal(pickCodec('eco', s), 'h264');
  const st = streamSettings('eco', s, { width: 1366 });
  assert.equal(st.width, 1280); assert.equal(st.height, 720); assert.equal(st.fps, 30);
});

test('no hardware HEVC/AV1 falls back to H.264 even on Quality', async () => {
  const s = await detectStreamSupport(fakeGlobal({ decode: { av1: { supported: true, smooth: false, powerEfficient: false }, hevc: { supported: false } } }));
  assert.equal(pickCodec('quality', s), 'h264');
  assert.equal(s.recommended, 'balanced');
});

test('codecs the WebRTC stack lacks are never picked', async () => {
  const s = await detectStreamSupport(fakeGlobal({ rtp: ['video/H264', 'video/VP8'] }));
  assert.equal(s.codecs.av1.supported, false);
  assert.equal(pickCodec('quality', s), 'h264');
});

test('without MediaCapabilities, H.264 still works', async () => {
  const g = fakeGlobal(); delete g.navigator.mediaCapabilities;
  const s = await detectStreamSupport(g);
  assert.equal(s.codecs.h264.supported, true);
  assert.equal(recommendPreset(s), 'eco');
});

test('settings never exceed the display', () => {
  const st = streamSettings('quality', { codecs: { h264: { supported: true } } }, { width: 1920 });
  assert.equal(st.width, 1920); assert.equal(st.height, 1080);
  assert.ok(st.bitrateKbps < 35000);
});
