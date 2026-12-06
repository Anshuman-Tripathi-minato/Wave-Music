// Virtual client for load and chaos tests. It runs the same ClockEstimator and
// JitterBuffer as the real web client, over a simulated link, with its own
// simulated local clock (random offset and ppm drift). For every frame it
// computes the TRUE instant it would start playing; comparing those instants
// across clients gives the inter-client skew.

import WebSocket from 'ws';
import { ClockEstimator, nextPingDelayMs } from '../../web/shared/clock.js';
import { JitterBuffer } from '../../web/shared/jitter.js';
import { parseFrame } from '../../web/shared/protocol.js';
import { SimLink } from './sim-net.js';
import { TransitTracker } from '../../web/shared/latency.js';

let counter = 0;

export class VirtualClient {
  constructor({ wsUrl, name, latencyMs = 5, jitterMs = 10, lossPct = 0, throttleKbps = 0, freeze = false, skewLog = null, deviceId }) {
    this.wsUrl = wsUrl;
    this.name = name || `vc-${++counter}`;
    this.deviceId = deviceId || `loadtest-${process.pid}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
    this.down = new SimLink({ latencyMs, jitterMs, lossPct });
    this.up = new SimLink({ latencyMs, jitterMs: jitterMs * 0.6 });
    this.throttleKbps = throttleKbps;
    this.freeze = freeze;
    this.skewLog = skewLog; // Map seq -> Map(name -> trueTime)
    // Simulated hardware clock of this device.
    this.clockOffset = (Math.random() - 0.5) * 20000;
    this.drift = (Math.random() - 0.5) * 100e-6; // +/-50 ppm
    this.clock = new ClockEstimator();
    this.jb = new JitterBuffer();
    this.targetLatencyMs = 400;
    this.tier = null;
    this.tierChanges = 0;
    this.closed = false;
    this.kicked = false;
    this.stats = { frames: 0, lateAtPlay: 0, played: 0, firstSeq: null, lastSeq: null, bytes: 0, bufferSamples: [], pings: 0 };
    this.timers = new Set();
    this.transit = new TransitTracker();
  }

  local(trueMs = performance.now()) { return trueMs * (1 + this.drift) + this.clockOffset; }
  trueFromLocal(localMs) { return (localMs - this.clockOffset) / (1 + this.drift); }
  serverNow() { return this.clock.toServer(this.local()); }

  start() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { perMessageDeflate: false, headers: { 'User-Agent': 'WaveLoadTest/1.0' } });
      this.ws = ws;
      ws.on('open', () => {
        this.up.deliver(() => this.send({ type: 'hello', role: 'client', name: this.name, deviceId: this.deviceId, ua: 'WaveLoadTest/1.0', capabilities: { platform: 'virtual' } }));
        this.schedulePing(0);
        if (this.throttleKbps) this.setupThrottle();
      });
      ws.on('message', (data, isBinary) => {
        this.stats.bytes += data.length;
        if (isBinary) this.down.deliver(() => this.onFrame(data), { droppable: true });
        else this.down.deliver(() => this.onControl(JSON.parse(data.toString()), resolve));
      });
      ws.on('close', (code) => { this.closed = true; this.closeCode = code; this.clearTimers(); resolve(); });
      ws.on('error', (err) => { if (!this.welcome) reject(err); });
    });
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  timer(fn, ms) {
    const id = setTimeout(() => { this.timers.delete(id); fn(); }, ms);
    this.timers.add(id);
  }

  clearTimers() {
    for (const t of this.timers) { clearTimeout(t); clearInterval(t); }
    this.timers.clear();
  }

  schedulePing(round) {
    this.timer(() => {
      if (this.closed || this.frozen) return;
      const t0 = this.local();
      this.up.deliver(() => this.send({ type: 'clock_ping', id: round + 1, t0 }));
      this.schedulePing(round + 1);
    }, nextPingDelayMs(this.stats.pings));
  }

  onControl(msg, resolve) {
    if (this.frozen) return;
    switch (msg.type) {
      case 'clock_pong':
        if (this.clock.addSample(msg.t0, msg.t1, msg.t2, this.local())) this.stats.pings++;
        break;
      case 'welcome':
        this.welcome = msg;
        this.targetLatencyMs = msg.targetLatencyMs;
        this.tier = msg.tier;
        this.startLoops();
        if (this.freeze) this.timer(() => this.doFreeze(), 1500);
        resolve();
        break;
      case 'set_latency':
        this.targetLatencyMs = msg.latencyMs;
        this.jb.retime((f) => f.captureTimeMs + this.targetLatencyMs);
        break;
      case 'set_tier':
        this.tier = msg.tier;
        this.tierChanges++;
        break;
      case 'kick':
        this.kicked = true;
        break;
      case 'room_full':
        this.roomFull = true;
        resolve();
        break;
      default:
        break;
    }
  }

  onFrame(data) {
    if (this.frozen || this.closed) return;
    let f;
    try { f = parseFrame(data); } catch { this.badFrames = (this.badFrames || 0) + 1; return; }
    this.stats.frames++;
    if (this.stats.firstSeq === null) this.stats.firstSeq = f.seq;
    this.stats.lastSeq = f.seq;
    this.lastTier = f.tier;
    f.durationMs = (f.samplesPerChannel / f.sampleRate) * 1000;
    f.playAtMs = f.captureTimeMs + this.targetLatencyMs;
    if (!this.clock.synced) { this.jb.insert(f, -Infinity); return; }
    this.transit.add(this.serverNow() - f.captureTimeMs);
    this.jb.insert(f, this.serverNow());
  }

  startLoops() {
    const play = setInterval(() => this.playTick(), 10);
    const stats = setInterval(() => this.sendStats(), 1000 + Math.random() * 50);
    this.timers.add(play);
    this.timers.add(stats);
  }

  playTick() {
    if (!this.clock.synced || this.frozen) return;
    const nowServer = this.serverNow();
    const due = this.jb.pop(nowServer, nowServer + 40);
    const nowTrue = performance.now();
    for (const f of due) {
      if (f.gap) continue;
      // The instant this device's speaker would start the frame, in true time.
      const trueAt = this.trueFromLocal(this.clock.toLocal(f.playAtMs));
      if (trueAt < nowTrue - 5) { this.stats.lateAtPlay++; continue; }
      this.stats.played++;
      if (this.skewLog && f.seq % 10 === 0) {
        let m = this.skewLog.get(f.seq);
        if (!m) { m = new Map(); this.skewLog.set(f.seq, m); }
        m.set(this.name, trueAt);
      }
    }
    if (Math.random() < 0.1) this.stats.bufferSamples.push(this.jb.bufferedMs(nowServer));
  }

  dropped() {
    return this.jb.stats.late + this.jb.stats.gaps + this.stats.lateAtPlay + this.down.lost;
  }

  expectedFrames() {
    return this.stats.firstSeq === null ? 0 : this.stats.lastSeq - this.stats.firstSeq + 1;
  }

  sendStats() {
    if (this.frozen) return;
    this.up.deliver(() => this.send({
      type: 'stats', deviceId: this.deviceId, bufferMs: this.jb.bufferedMs(this.serverNow()),
      droppedFrames: this.dropped(), underruns: this.stats.lateAtPlay, rttMs: this.clock.rtt,
      offsetMs: this.clock.offset, jitterMs: this.clock.jitter, outputLatencyMs: 0,
      rxKbps: 0, tier: this.tier, framesReceived: this.stats.frames, playing: true,
      transitP98Ms: this.transit.percentile(0.98),
    }));
  }

  /** Stop reading the socket entirely (a hung tab / frozen phone). */
  doFreeze() {
    this.frozen = true;
    this.ws._socket?.pause();
    this.clearTimers();
  }

  /** Read at most `throttleKbps` from the socket, by pausing it in 100 ms windows. */
  setupThrottle() {
    const sock = this.ws._socket;
    const budget = (this.throttleKbps * 1000) / 8 / 10;
    let used = 0;
    sock.on('data', (d) => {
      used += d.length;
      if (used >= budget) sock.pause();
    });
    const id = setInterval(() => {
      used = Math.max(0, used - budget);
      if (used < budget && !this.frozen) sock.resume();
    }, 100);
    this.timers.add(id);
  }

  leave() {
    this.clearTimers();
    this.send({ type: 'bye' });
    try { this.ws.close(); } catch { /* ignore */ }
    this.closed = true;
  }

  summary() {
    const exp = Math.max(1, this.expectedFrames());
    const buf = this.stats.bufferSamples;
    return {
      name: this.name,
      tier: ['A', 'B', 'C'][this.lastTier ?? this.tier] ?? '?',
      tierChanges: this.tierChanges,
      frames: this.stats.frames,
      expected: this.expectedFrames(),
      dropped: this.dropped(),
      dropPct: (this.dropped() / exp) * 100,
      bufferAvg: buf.length ? buf.reduce((a, b) => a + b, 0) / buf.length : 0,
      bufferMin: buf.length ? Math.min(...buf) : 0,
      rttMs: this.clock.rtt,
    };
  }

  /** Counters at a point in time, so a report can exclude the warm-up. */
  mark() {
    return { dropped: this.dropped(), expected: this.expectedFrames(), frames: this.stats.frames };
  }
}
