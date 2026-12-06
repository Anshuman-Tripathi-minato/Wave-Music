// Opus via WebCodecs. The host encodes each 20 ms block ONCE and the same
// bytes go to every device; devices decode locally. WebCodecs needs a secure
// context, which the internet-mode pages always are (https).
//
// Chunk timestamps carry the frame's seq (seq * 20 000 µs), so decoded
// output can be matched back to its capture time.

const US_PER_FRAME = 20000;

/**
 * How far decoded Opus audio lags its input (encoder look-ahead, 312 samples
 * at 48 kHz). The host shifts its uncompressed paths by the same amount.
 */
export const OPUS_DELAY_MS = 6.5;

const encConfig = (bitrate = 96000) => ({
  codec: 'opus',
  sampleRate: 48000,
  numberOfChannels: 2,
  bitrate,
  opus: { frameDuration: US_PER_FRAME, complexity: 7, packetlossperc: 5, useinbandfec: true },
});
const DEC_CONFIG = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };

export async function opusDecodeSupported() {
  if (typeof AudioDecoder === 'undefined') return false;
  try {
    return !!(await AudioDecoder.isConfigSupported(DEC_CONFIG)).supported;
  } catch {
    return false;
  }
}

export async function opusEncodeSupported() {
  if (typeof AudioEncoder === 'undefined') return false;
  try {
    return !!(await AudioEncoder.isConfigSupported(encConfig())).supported;
  } catch {
    return false;
  }
}

export class OpusEncoderStream {
  /** onPacket(seq, Uint8Array) */
  constructor(onPacket, { bitrate = 96000 } = {}) {
    this.onPacket = onPacket;
    this.config = encConfig(bitrate);
    this.lastSeq = null;
    this.errors = 0;
    this.create();
  }

  create() {
    this.enc = new AudioEncoder({
      output: (chunk) => {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        this.onPacket(Math.round(chunk.timestamp / US_PER_FRAME), bytes);
      },
      error: () => {
        this.errors++;
        setTimeout(() => this.create(), 100);
      },
    });
    this.enc.configure(this.config);
    this.lastSeq = null;
  }

  /** int16: 960 interleaved stereo frames. */
  encode(int16, seq) {
    if (this.enc.state !== 'configured') return;
    if (this.lastSeq !== null && seq !== ((this.lastSeq + 1) >>> 0)) {
      // Timeline jumped (capture restarted): start a fresh encoder stream.
      this.enc.reset();
      this.enc.configure(this.config);
    }
    this.lastSeq = seq;
    const data = new AudioData({
      format: 's16', sampleRate: 48000, numberOfChannels: 2, numberOfFrames: int16.length / 2,
      timestamp: seq * US_PER_FRAME, data: int16,
    });
    this.enc.encode(data);
    data.close();
  }

  close() {
    try { this.enc.close(); } catch { /* ignore */ }
  }
}

export class OpusDecoderStream {
  /** onFrame(frame with f32 channels), ready for WavePlayer.ingest() */
  constructor(onFrame) {
    this.onFrame = onFrame;
    // Outputs come back one per packet in decode order. Chrome's output
    // timestamps follow its own running count, not the input's, so frames are
    // matched to their metadata by order.
    this.pending = [];
    this.decoded = new Set();
    this.errors = 0;
    this.create();
  }

  create() {
    this.pending = [];
    this.dec = new AudioDecoder({
      output: (ad) => this.output(ad),
      error: () => {
        this.errors++;
        setTimeout(() => this.create(), 50);
      },
    });
    this.dec.configure(DEC_CONFIG);
  }

  /** f: parsed frame (protocol.parseFrame) of type OPUS. Duplicates are ignored. */
  decode(f) {
    if (this.decoded.has(f.seq) || this.dec.state !== 'configured') return false;
    this.decoded.add(f.seq);
    if (this.decoded.size > 400) this.decoded.delete(this.decoded.values().next().value);
    this.pending.push({ seq: f.seq, captureTimeMs: f.captureTimeMs });
    this.dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: (f.seq % 1e6) * US_PER_FRAME, data: f.payload }));
    return true;
  }

  output(ad) {
    const meta = this.pending.shift();
    if (!meta) { ad.close(); return; }
    const n = ad.numberOfFrames;
    const f32 = [];
    for (let c = 0; c < ad.numberOfChannels; c++) {
      const ch = new Float32Array(n);
      ad.copyTo(ch, { planeIndex: c, format: 'f32-planar' });
      f32.push(ch);
    }
    const frame = {
      seq: meta.seq, tier: 3, captureTimeMs: meta.captureTimeMs, channels: ad.numberOfChannels, sampleRate: ad.sampleRate, samplesPerChannel: n, f32,
    };
    ad.close();
    this.onFrame(frame);
  }

  close() {
    try { this.dec.close(); } catch { /* ignore */ }
  }
}
