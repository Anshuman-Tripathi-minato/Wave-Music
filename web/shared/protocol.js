// Wave Music wire protocol. Shared by the server, the browser pages, the
// load-test tool and the unit tests. Pure module: no DOM, no Node APIs.
//
// Binary audio frame, little-endian, 20-byte header:
//   off 0  u8   type             (FrameType)
//   off 1  u8   tier             (0 = A, 1 = B, 2 = C)
//   off 2  u32  seq              (frame sequence number, wraps never in practice: 2^32 * 20 ms = 2.7 years)
//   off 6  f64  hostCaptureTimeMs (server clock, ms since epoch, of the frame's first sample)
//   off 14 u16  channels
//   off 16 u32  sampleRate
//   off 20 ...  payload          (PCM Int16 interleaved for FrameType.PCM16)

export const PROTOCOL_VERSION = 1;
export const HEADER_BYTES = 20;
export const FRAME_MS = 20;

export const FrameType = Object.freeze({
  PCM16: 1,
  OPUS: 2, // internet (peer-to-peer) mode: Opus via WebCodecs, tier OPUS_TIER
});

export const TIERS = Object.freeze([
  Object.freeze({ id: 0, name: 'A', label: '48 kHz stereo PCM', sampleRate: 48000, channels: 2 }),
  Object.freeze({ id: 1, name: 'B', label: '48 kHz mono PCM', sampleRate: 48000, channels: 1 }),
  Object.freeze({ id: 2, name: 'C', label: '24 kHz mono PCM', sampleRate: 24000, channels: 1 }),
]);
export const TIER_IDS = TIERS.map((t) => t.id);
/** Opus tier used by the internet (peer-to-peer) mode; not part of the Wi-Fi PCM ladder. */
export const OPUS_TIER = 3;
export const OPUS_INFO = Object.freeze({ id: 3, name: 'O', label: 'Opus 96 kbps stereo', sampleRate: 48000, channels: 2, kbps: 96 });
export const LOWEST_TIER = 2;
export const HIGHEST_TIER = 0;

const ALLOWED_RATES = new Set([16000, 22050, 24000, 32000, 44100, 48000]);
export const MAX_FRAME_SAMPLES = 4800; // 100 ms at 48 kHz per channel

export function tierName(id) {
  if (id === OPUS_TIER) return OPUS_INFO.name;
  return TIERS[id] ? TIERS[id].name : '?';
}

export function tierFromName(name) {
  if (name === null || name === undefined || name === 'auto') return null;
  const t = TIERS.find((x) => x.name === String(name).toUpperCase() || x.id === name);
  return t ? t.id : undefined;
}

/** Payload bit rate of a tier in kbit/s (PCM16), excluding headers. */
export function tierPayloadKbps(id) {
  const t = TIERS[id];
  return (t.sampleRate * t.channels * 16) / 1000;
}

/** On-the-wire kbit/s of a tier including the 20-byte header and ~6 bytes WebSocket framing per 20 ms frame. */
export function tierWireKbps(id) {
  const t = TIERS[id];
  const payloadBytes = (t.sampleRate * FRAME_MS) / 1000 * t.channels * 2;
  return ((payloadBytes + HEADER_BYTES + 6) * 8 * (1000 / FRAME_MS)) / 1000;
}

/**
 * Write a frame into a new Uint8Array (or into `out` if provided and large enough).
 * payload: Uint8Array (raw bytes) or Int16Array.
 */
export function encodeFrame({ type = FrameType.PCM16, tier, seq, captureTimeMs, channels, sampleRate, payload }, out) {
  const pbytes = payload instanceof Int16Array
    ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
    : payload;
  const total = HEADER_BYTES + pbytes.byteLength;
  const buf = out && out.byteLength >= total ? out : new Uint8Array(total);
  writeHeader(buf, { type, tier, seq, captureTimeMs, channels, sampleRate });
  buf.set(pbytes, HEADER_BYTES);
  return buf.byteLength === total ? buf : buf.subarray(0, total);
}

export function writeHeader(buf, { type = FrameType.PCM16, tier, seq, captureTimeMs, channels, sampleRate }) {
  const dv = new DataView(buf.buffer, buf.byteOffset, HEADER_BYTES);
  dv.setUint8(0, type);
  dv.setUint8(1, tier);
  dv.setUint32(2, seq >>> 0, true);
  dv.setFloat64(6, captureTimeMs, true);
  dv.setUint16(14, channels, true);
  dv.setUint32(16, sampleRate, true);
}

export class FrameError extends Error {}

/**
 * Parse and validate a frame. Accepts ArrayBuffer, Uint8Array or Node Buffer.
 * Returns { type, tier, seq, captureTimeMs, channels, sampleRate, samplesPerChannel, payload }
 * where payload is a Uint8Array view (no copy). Throws FrameError on any invalid input.
 */
export function parseFrame(input) {
  let u8;
  if (input instanceof ArrayBuffer) u8 = new Uint8Array(input);
  else if (ArrayBuffer.isView(input)) u8 = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  else throw new FrameError('not binary');
  if (u8.byteLength < HEADER_BYTES) throw new FrameError('short frame');
  const dv = new DataView(u8.buffer, u8.byteOffset, HEADER_BYTES);
  const type = dv.getUint8(0);
  const tier = dv.getUint8(1);
  const seq = dv.getUint32(2, true);
  const captureTimeMs = dv.getFloat64(6, true);
  const channels = dv.getUint16(14, true);
  const sampleRate = dv.getUint32(16, true);
  if (type !== FrameType.PCM16 && type !== FrameType.OPUS) throw new FrameError('bad type');
  if (type === FrameType.OPUS ? tier !== OPUS_TIER : tier > LOWEST_TIER) throw new FrameError('bad tier');
  if (!Number.isFinite(captureTimeMs) || captureTimeMs < 0) throw new FrameError('bad time');
  if (channels < 1 || channels > 2) throw new FrameError('bad channels');
  if (!ALLOWED_RATES.has(sampleRate)) throw new FrameError('bad rate');
  const payload = u8.subarray(HEADER_BYTES);
  let samplesPerChannel = 0;
  if (type === FrameType.PCM16) {
    const bytesPerFrame = 2 * channels;
    if (payload.byteLength === 0 || payload.byteLength % bytesPerFrame !== 0) throw new FrameError('bad payload length');
    samplesPerChannel = payload.byteLength / bytesPerFrame;
    if (samplesPerChannel > MAX_FRAME_SAMPLES) throw new FrameError('frame too long');
  } else if (payload.byteLength === 0 || payload.byteLength > 4000) {
    throw new FrameError('bad opus payload');
  }
  return { type, tier, seq, captureTimeMs, channels, sampleRate, samplesPerChannel, payload };
}

/** Int16 view of a PCM payload; copies only if the bytes are not 2-byte aligned. */
export function pcmView(payload) {
  if (payload.byteOffset % 2 === 0) return new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength >> 1);
  const copy = new Uint8Array(payload.byteLength);
  copy.set(payload);
  return new Int16Array(copy.buffer);
}

export function frameDurationMs(f) {
  return (f.samplesPerChannel / f.sampleRate) * 1000;
}

// ---------------------------------------------------------------- control messages

export const MAX_CONTROL_BYTES = 8192;

const CONTROL_TYPES = new Set([
  'hello', 'welcome', 'clock_ping', 'clock_pong', 'device_list', 'set_volume', 'set_mute',
  'set_delay', 'set_latency', 'set_tier', 'set_global_tier', 'kick', 'stream_state', 'stats',
  'resync', 'forget_device', 'rename', 'error', 'room_full', 'host_stats', 'capacity',
  'calibration', 'set_master_volume', 'bye', 'set_auto_latency', 'ping', 'pong',
]);

/** Parse a JSON control message defensively. Returns the object or null. */
export function parseControl(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_CONTROL_BYTES) return null;
  let msg;
  try { msg = JSON.parse(text); } catch { return null; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (typeof msg.type !== 'string' || !CONTROL_TYPES.has(msg.type)) return null;
  return msg;
}

export function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function cleanString(v, maxLen, fallback = '') {
  if (typeof v !== 'string') return fallback;
  // Strip control characters and angle brackets; collapse whitespace.
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  return s || fallback;
}

export const LIMITS = Object.freeze({
  latencyMin: 150,
  latencyAutoMin: 60,
  latencyMax: 2000,
  latencyDefault: 400,
  latencyManyClients: 600,
  manyClientsThreshold: 8,
  delayMin: -500,
  delayMax: 500,
  volumeMin: 0,
  volumeMax: 1.5,
});
