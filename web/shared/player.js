// WavePlayer: schedules received frames on a Web Audio timeline so every
// device plays sample N at the same wall-clock instant.
//
// Works in NON-secure contexts (plain http on a LAN IP): no AudioWorklet, no
// WebCodecs, just AudioBufferSourceNode.start(when).
//
//   playAt(server clock) = hostCaptureTime + targetLatency + userDelay
//   ctxTime(playAt)      = mapping from server clock -> local performance.now()
//                          (clock offset) -> AudioContext time at the speaker
//                          (getOutputTimestamp, which already includes the
//                          output latency; fallback: currentTime - outputLatency)
//
// Consecutive frames are chained on a sample-continuous cursor. The drift
// controller compares the cursor with the ideal position and nudges each
// source's playbackRate (+/-0.4 % max) so clocks that drift stay locked;
// big errors trigger a hard resync with short fades (no clicks).

import { parseFrame, pcmView, LIMITS } from './protocol.js';
import { JitterBuffer } from './jitter.js';
import { DriftController } from './drift.js';
import { applyFade } from './dsp.js';
import { TransitTracker } from './latency.js';

const LOOKAHEAD_MS = 220;
const FADE_MS = 4;

export class WavePlayer extends EventTarget {
  constructor({ ctx, conn, destination }) {
    super();
    this.ctx = ctx;
    this.conn = conn;
    this.master = ctx.createGain();
    this.master.connect(destination || ctx.destination);
    this.jb = new JitterBuffer();
    this.drift = new DriftController();
    this.targetLatencyMs = LIMITS.latencyDefault;
    this.delayMs = 0;
    this.volume = 1;
    this.muted = false;
    this.cursor = null; // ctx seconds where the next frame starts
    this.needFadeIn = true;
    this.scheduled = []; // { src, start, end, frame }
    this.mapOffset = null; // smoothed (ctxTime*1000 - perfTime) in ms
    this.stats = { late: 0, underruns: 0, resyncs: 0, framesReceived: 0, invalid: 0 };
    this.transit = new TransitTracker();
    this.lastFrameAt = 0;
    this.currentTier = null;
    this.running = false;
    this.timer = null;
    this.onFrame = (ev) => this.receive(ev.detail);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.conn.addEventListener('frame', this.onFrame);
    this.timer = setInterval(() => this.tick(), 25);
    this.applyGain();
  }

  stop() {
    this.running = false;
    this.conn.removeEventListener('frame', this.onFrame);
    clearInterval(this.timer);
    this.flushScheduled(true);
    this.jb.reset();
    this.cursor = null;
  }

  // ------------------------------------------------------------ settings

  setVolume(v) { this.volume = Math.max(0, Math.min(LIMITS.volumeMax, Number(v) || 0)); this.applyGain(); }
  setMuted(m) { this.muted = !!m; this.applyGain(); }

  applyGain() {
    const g = this.muted ? 0 : this.volume;
    this.master.gain.setTargetAtTime(g, this.ctx.currentTime, 0.03);
  }

  setDelay(ms) {
    this.delayMs = Math.max(LIMITS.delayMin, Math.min(LIMITS.delayMax, Number(ms) || 0));
    this.retime();
  }

  setLatency(ms) {
    this.targetLatencyMs = Math.max(LIMITS.latencyAutoMin, Math.min(LIMITS.latencyMax, Number(ms) || LIMITS.latencyDefault));
    this.retime();
  }

  playAtFor(captureTimeMs) {
    return captureTimeMs + this.targetLatencyMs + this.delayMs;
  }

  retime() {
    let shift = 0;
    const fix = (f) => {
      const next = this.playAtFor(f.captureTimeMs);
      shift = next - f.playAtMs;
      return next;
    };
    this.jb.retime(fix);
    for (const s of this.scheduled) if (s.frame) s.frame.playAtMs = fix(s.frame);
    // Small changes are slewed by the drift controller; big ones restart the
    // timeline right away (already-scheduled audio is re-queued, not lost).
    if (Math.abs(shift) > this.drift.hardResyncMs) this.hardResync();
    this.tick();
  }

  /** Forget the clock/time mapping and rebuild the schedule (host "resync"). */
  resync() {
    this.mapOffset = null;
    this.hardResync();
    this.tick();
  }

  // ------------------------------------------------------------ receive

  receive(arrayBuffer) {
    let f;
    try {
      f = parseFrame(arrayBuffer);
    } catch {
      this.stats.invalid++;
      return;
    }
    this.ingest(f);
  }

  /**
   * Add an already-parsed frame: { seq, tier, captureTimeMs, channels,
   * sampleRate, samplesPerChannel } plus either `payload` (Int16 PCM bytes)
   * or `f32` (one Float32Array per channel, e.g. from an Opus decoder).
   */
  ingest(f) {
    this.stats.framesReceived++;
    this.lastFrameAt = performance.now();
    f.durationMs = (f.samplesPerChannel / f.sampleRate) * 1000;
    f.playAtMs = this.playAtFor(f.captureTimeMs);
    // How long after capture this frame could be heard at the earliest
    // (arrival + this device's output pipeline): drives auto latency.
    if (this.conn.synced) this.transit.add(this.conn.serverNow() - f.captureTimeMs + this.outputLeadMs());
    if (!this.conn.synced) {
      // Prebuffer while the first 8 clock rounds complete.
      this.jb.insert(f, -Infinity);
      return;
    }
    const r = this.jb.insert(f, this.conn.serverNow());
    if (r === 'reset') this.hardResync();
    // Event-driven scheduling keeps working when timers are throttled in background tabs.
    this.tick();
  }

  // ------------------------------------------------------------ time mapping

  /** Update the smoothed perf->ctx mapping. Returns true if valid. */
  updateMapping() {
    const ctx = this.ctx;
    if (ctx.state !== 'running') return false;
    let m;
    let viaOutput = false;
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
        m = ts.contextTime * 1000 - ts.performanceTime;
        viaOutput = true;
      }
    }
    if (!viaOutput) {
      m = ctx.currentTime * 1000 - performance.now() - this.outputLatencyMs();
    }
    if (this.mapOffset === null || Math.abs(m - this.mapOffset) > 25) {
      this.mapOffset = m; // first sample or a real discontinuity (device change)
    } else {
      this.mapOffset += 0.05 * (m - this.mapOffset);
    }
    return true;
  }

  outputLatencyMs() {
    const ol = this.ctx.outputLatency;
    if (Number.isFinite(ol) && ol > 0) return ol * 1000;
    const bl = this.ctx.baseLatency;
    return Number.isFinite(bl) ? bl * 1000 : 0;
  }

  /**
   * How far ahead of "now at the speaker" audio must be scheduled: the
   * AudioContext renders ahead of what is audible (output buffers, Bluetooth).
   */
  outputLeadMs() {
    if (this.mapOffset === null || this.ctx.state !== 'running') return this.outputLatencyMs() + 5;
    const audibleCtxMs = performance.now() + this.mapOffset;
    return Math.max(0, this.ctx.currentTime * 1000 - audibleCtxMs) + 5;
  }

  serverToCtx(serverMs) {
    const perf = serverMs - this.conn.clock.offset;
    return (perf + this.mapOffset) / 1000;
  }

  // ------------------------------------------------------------ scheduling

  tick() {
    if (!this.running || !this.conn.synced) return;
    if (!this.updateMapping()) return;
    const nowServer = this.conn.serverNow();
    // Reap finished sources.
    const ct = this.ctx.currentTime;
    if (this.scheduled.length && this.scheduled[0].end < ct) {
      this.scheduled = this.scheduled.filter((s) => s.end >= ct);
    }
    for (let pass = 0; pass < 3; pass++) {
      const due = this.jb.pop(nowServer, nowServer + LOOKAHEAD_MS);
      let resynced = false;
      for (let i = 0; i < due.length; i++) {
        if (this.schedule(due[i]) === 'resync') {
          // Put the rest back too and rebuild the timeline from scratch.
          this.jb.unpop(due.slice(i + 1));
          resynced = true;
          break;
        }
      }
      if (!resynced) break;
    }
  }

  schedule(frame) {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const ideal = this.serverToCtx(frame.playAtMs);
    const durS = frame.durationMs / 1000;

    if (this.cursor !== null && this.cursor < now + 0.003) {
      // We ran dry: everything scheduled has played out.
      this.stats.underruns++;
      this.cursor = null;
    }
    let rate = 1;
    if (this.cursor === null) {
      if (ideal < now + 0.003) { this.stats.late++; return; }
      this.cursor = ideal;
      this.needFadeIn = true;
      this.drift.reset();
    } else {
      const r = this.drift.update((this.cursor - ideal) * 1000);
      if (r.hardResync) {
        this.stats.resyncs++;
        this.hardResync([frame]);
        return 'resync';
      }
      rate = r.rate;
    }

    if (frame.gap) {
      // Missing frame: leave silence on the timeline and fade the next one in.
      this.cursor += durS / rate;
      this.needFadeIn = true;
      return;
    }

    const start = this.cursor;
    const fadeIn = this.needFadeIn;
    this.needFadeIn = false;
    if (frame.xfadeFrom && !frame.xfadeFrom.gap) {
      // Tier switch: the same 20 ms of audio in both tiers, crossfaded in place.
      this.play(frame.xfadeFrom, start, rate, { fadeOut: true, fadeIn, full: true, track: false });
      this.play(frame, start, rate, { fadeIn: true, full: true });
    } else {
      this.play(frame, start, rate, { fadeIn });
    }
    if (this.currentTier !== frame.tier) {
      this.currentTier = frame.tier;
      this.dispatchEvent(new CustomEvent('tier', { detail: frame.tier }));
    }
    this.cursor += durS / rate;
  }

  play(frame, when, rate, { fadeIn = false, fadeOut = false, full = false, track = true } = {}) {
    const n = frame.samplesPerChannel;
    const ch = frame.channels;
    const buf = this.ctx.createBuffer(ch, n, frame.sampleRate);
    const pcm = frame.f32 ? null : pcmView(frame.payload);
    for (let c = 0; c < ch; c++) {
      const out = buf.getChannelData(c);
      if (frame.f32) out.set(frame.f32[c].subarray(0, n));
      else for (let i = 0, j = c; i < n; i++, j += ch) out[i] = pcm[j] / 32768;
      const ramp = full ? n : Math.round((FADE_MS / 1000) * frame.sampleRate);
      if (fadeIn) applyFade(out, ramp, true);
      if (fadeOut) applyFade(out, ramp, false);
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    src.connect(this.master);
    src.start(Math.max(when, this.ctx.currentTime));
    this.scheduled.push({ src, start: when, end: when + n / frame.sampleRate / rate, frame: track ? frame : null });
  }

  /**
   * Stop everything not yet audible, put those frames back into the jitter
   * buffer and restart the timeline from the ideal position.
   */
  hardResync(extra = []) {
    const back = this.flushScheduled(false);
    this.jb.unpop([...back, ...extra.filter((f) => !f.gap)]);
    this.cursor = null;
    this.needFadeIn = true;
    this.drift.reset();
  }

  flushScheduled(all) {
    const now = this.ctx.currentTime;
    const keep = [];
    const back = [];
    for (const s of this.scheduled) {
      if (all || s.start > now + 0.005) {
        try { s.src.stop(); } catch { /* not started */ }
        s.src.disconnect();
        if (!all && s.frame) back.push(s.frame);
      } else {
        keep.push(s);
      }
    }
    this.scheduled = keep;
    return back;
  }

  // ------------------------------------------------------------ stats

  bufferMs() {
    if (!this.conn.synced) return 0;
    const ahead = this.cursor !== null ? Math.max(0, (this.cursor - this.ctx.currentTime) * 1000) : 0;
    return this.jb.bufferedMs(this.conn.serverNow() + ahead) + ahead;
  }

  snapshot() {
    const j = this.jb.stats;
    return {
      bufferMs: Math.round(this.bufferMs()),
      droppedFrames: j.late + j.gaps + j.overflow + this.stats.late,
      underruns: this.stats.underruns,
      resyncs: this.stats.resyncs,
      framesReceived: this.stats.framesReceived,
      syncErrorMs: Math.round(this.drift.errMs * 10) / 10,
      rate: this.drift.rate,
      outputLatencyMs: Math.round(this.outputLatencyMs()),
      playing: this.running && performance.now() - this.lastFrameAt < 1000 && this.cursor !== null,
      tier: this.currentTier,
      transitP98Ms: this.transit.percentile(0.98),
      targetLatencyMs: this.targetLatencyMs,
    };
  }
}

/**
 * iOS Safari routes Web Audio through the "ambient" session (muted by the
 * ring/silent switch) unless media is playing. Playing a silent looping
 * <audio> element during the Join tap switches it to playback.
 */
export function unlockIOSAudio() {
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
  } catch { /* ignore */ }
  try {
    const rate = 8000;
    const samples = rate; // 1 s
    const bytes = new Uint8Array(44 + samples);
    const dv = new DataView(bytes.buffer);
    const w = (o, s) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); dv.setUint32(4, 36 + samples, true); w(8, 'WAVE'); w(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true); dv.setUint32(28, rate, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
    w(36, 'data'); dv.setUint32(40, samples, true);
    bytes.fill(128, 44);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    const el = document.createElement('audio');
    el.src = url;
    el.loop = true;
    el.setAttribute('playsinline', '');
    el.volume = 0.01;
    el.play().catch(() => {});
    return el;
  } catch {
    return null;
  }
}

/**
 * Create and resume an AudioContext; must be called inside a user gesture.
 * 'interactive' keeps the output pipeline short (low latency). The extra
 * lead a device still needs is measured and folded into auto latency.
 */
export async function createAudioContext(latencyHint = 'interactive') {
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try {
    ctx = new AC({ sampleRate: 48000, latencyHint });
  } catch {
    ctx = new AC();
  }
  if (ctx.state !== 'running') await ctx.resume();
  return ctx;
}
