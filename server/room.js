// The Wave room: one host, up to N clients.
//
// Fan-out design (see docs/DESIGN.md):
//  - The host sends Tier A frames (48 kHz stereo Int16). For every frame the
//    server builds Tier B (mono) and Tier C (24 kHz mono) exactly ONCE, then
//    hands the very same Buffer object to every client on that tier. ws does
//    not copy unmasked server->client payloads, so fan-out is zero-copy.
//  - Each client has a bounded SendQueue. We only write to its socket while
//    ws.bufferedAmount is under a small high-water mark; otherwise frames wait
//    in the queue, and when the queue is full the OLDEST frame is dropped and
//    counted. Nothing ever blocks the broadcast loop.
//  - Tier selection runs per client (TierSelector) from its 1 s stats plus the
//    server-side drop counter, with hysteresis and a capacity budget.

import { performance } from 'node:perf_hooks';
import crypto from 'node:crypto';
import {
  parseFrame, pcmView, writeHeader, parseControl, clampNum, cleanString, FrameError,
  HEADER_BYTES, FRAME_MS, FrameType, TIERS, LOWEST_TIER, tierName, tierFromName, tierWireKbps, LIMITS,
} from '../web/shared/protocol.js';
import { downmixToMono, Decimator2 } from '../web/shared/dsp.js';
import { TierSelector } from '../web/shared/tiers.js';
import { LatencyController } from '../web/shared/latency.js';
import { SendQueue } from './sendqueue.js';
import { TokenBucket, FailureLimiter } from './ratelimit.js';
import { isLoopback, cleanAddr, deviceTypeFromUA, hotspotHints } from './net.js';

export const serverNow = () => performance.timeOrigin + performance.now();

const OPEN = 1;
const HEARTBEAT_MS = 1500;
const DEAD_AFTER_MS = 5000;
const HELLO_TIMEOUT_MS = 10000;
const QUEUE_FRAMES = 10; // 200 ms of audio waiting per client, max
const HIGH_WATER_FRAMES = 6; // let at most ~120 ms sit in the ws buffer before queueing
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_UPLINK_MBPS = 40;

export class Room {
  constructor({ cfg, log, store }) {
    this.cfg = cfg;
    this.log = log;
    this.store = store;
    this.conns = new Set();
    this.clients = new Map(); // deviceId -> client
    this.host = null;
    this.pinLimiter = new FailureLimiter();
    this.kicked = new Map(); // deviceId -> until
    this.recentlyLeft = new Map(); // deviceId -> ts
    this.state = {
      streaming: false,
      seq: 0,
      lastFrameAt: 0,
      targetLatencyMs: cfg.latencyMs,
      globalTier: null, // null = auto
      calibration: false,
      startedAt: 0,
      autoLatency: cfg.autoLatency !== false,
    };
    this.latencyCtl = new LatencyController({ initialMs: cfg.latencyMs });
    this.decimator = new Decimator2();
    this.monoScratch = new Int16Array(4800);
    this.metrics = {
      framesIn: 0, invalidFrames: 0, bytesOutTotal: 0, lastBytesOut: 0,
      totalKbps: 0, cpuPercent: 0, lastCpu: process.cpuUsage(), lastTick: serverNow(),
      learnedLimitMbps: 0, congestionEvents: 0, cleanSince: serverNow(), fanoutUsAvg: 0,
    };
    this.heartbeat = setInterval(() => this.heartbeatTick(), HEARTBEAT_MS);
    this.ticker = setInterval(() => this.statsTick(), 1000);
    this.heartbeat.unref?.();
    this.ticker.unref?.();
  }

  // ------------------------------------------------------------------ connections

  handleConnection(ws, req) {
    try { req.socket.setNoDelay(true); } catch { /* ignore */ }
    const conn = {
      id: crypto.randomUUID().slice(0, 8),
      ws,
      ip: cleanAddr(req.socket.remoteAddress),
      loopback: isLoopback(req.socket.remoteAddress),
      role: null,
      client: null,
      bucket: new TokenBucket(40, 80),
      lastPong: serverNow(),
      invalid: 0,
      ua: cleanString(req.headers['user-agent'] || '', 300),
    };
    this.conns.add(conn);
    const helloTimer = setTimeout(() => {
      if (!conn.role) this.closeConn(conn, 4000, 'hello timeout');
    }, HELLO_TIMEOUT_MS);

    ws.on('pong', () => { conn.lastPong = serverNow(); });
    ws.on('message', (data, isBinary) => {
      const t1 = serverNow();
      conn.lastPong = t1; // any traffic proves liveness
      if (isBinary) {
        if (conn.role === 'host') this.onHostFrame(conn, data);
        else this.strike(conn, 'binary from non-host');
        return;
      }
      if (!conn.bucket.take(1, Date.now())) {
        if (conn.bucket.rejected > 400) this.closeConn(conn, 1008, 'rate limit');
        return;
      }
      if (data.length > 8192) return this.strike(conn, 'oversized control');
      const msg = parseControl(data.toString('utf8'));
      if (!msg) return this.strike(conn, 'bad control');
      try {
        this.onControl(conn, msg, t1);
      } catch (err) {
        this.log.warn('control handler error', { err, type: msg.type });
      }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      this.onClose(conn);
    });
    ws.on('error', (err) => this.log.debug('socket error', { err, conn: conn.id }));
    // Flush a client's queue as soon as its socket drains.
    req.socket.on('drain', () => { if (conn.client) this.flush(conn.client); });
  }

  strike(conn, why) {
    conn.invalid++;
    this.log.debug('rejected message', { conn: conn.id, why });
    if (conn.invalid > 50) this.closeConn(conn, 1008, 'too many invalid messages');
  }

  send(conn, obj) {
    if (conn && conn.ws.readyState === OPEN) conn.ws.send(JSON.stringify(obj));
  }

  closeConn(conn, code, reason) {
    try { conn.ws.close(code, reason); } catch { /* ignore */ }
    setTimeout(() => { try { conn.ws.terminate(); } catch { /* ignore */ } }, 1000).unref?.();
  }

  onClose(conn) {
    this.conns.delete(conn);
    if (conn.role === 'host' && this.host === conn) {
      this.host = null;
      this.log.info('host disconnected; clients wait for host');
      this.setStreaming(false, 'waiting_host');
    }
    const c = conn.client;
    if (c && this.clients.get(c.deviceId) === c) {
      this.clients.delete(c.deviceId);
      c.queue.clear();
      this.recentlyLeft.set(c.deviceId, Date.now());
      this.store.upsert(c.deviceId, { lastSeen: Date.now() });
      this.log.info('client left', { deviceId: c.deviceId, name: c.name, clients: this.clients.size });
      this.pushDeviceList();
    }
  }

  // ------------------------------------------------------------------ control

  onControl(conn, msg, t1) {
    if (msg.type === 'clock_ping') {
      // Answer before anything else so queueing does not skew the estimate.
      if (!Number.isFinite(msg.t0)) return;
      this.send(conn, { type: 'clock_pong', id: msg.id | 0, t0: msg.t0, t1, t2: serverNow() });
      return;
    }
    if (msg.type === 'hello') return this.onHello(conn, msg);
    if (!conn.role) return this.strike(conn, 'message before hello');
    if (conn.role === 'host') return this.onHostControl(conn, msg);
    return this.onClientControl(conn, msg);
  }

  onHello(conn, msg) {
    if (conn.role) return;
    const role = msg.role === 'host' ? 'host' : 'client';
    const ipKey = conn.ip;
    if (this.cfg.pin && this.pinLimiter.isBlocked(ipKey)) {
      this.send(conn, { type: 'error', code: 'pin_blocked', message: 'Too many wrong PINs. Try again in a minute.' });
      return this.closeConn(conn, 4005, 'pin blocked');
    }
    const pinOk = !this.cfg.pin || String(msg.pin || '') === this.cfg.pin;

    if (role === 'host') {
      if (!conn.loopback && !this.cfg.allowRemoteHost) {
        this.send(conn, { type: 'error', code: 'host_local_only', message: 'Open the host dashboard on the host laptop at http://localhost:' + this.cfg.port + '/host' });
        return this.closeConn(conn, 4006, 'host must be local');
      }
      if (!conn.loopback && !pinOk) {
        this.pinLimiter.fail(ipKey);
        this.send(conn, { type: 'error', code: 'bad_pin', message: 'Wrong PIN' });
        return this.closeConn(conn, 4004, 'bad pin');
      }
      if (this.host) {
        this.send(this.host, { type: 'error', code: 'host_replaced', message: 'Another host dashboard took over.' });
        this.closeConn(this.host, 4007, 'host replaced');
      }
      conn.role = 'host';
      this.host = conn;
      this.send(conn, {
        type: 'welcome', role: 'host', serverTime: serverNow(), targetLatencyMs: this.state.targetLatencyMs,
        globalTier: tierName(this.state.globalTier ?? -1), maxClients: this.cfg.maxClients, pinRequired: !!this.cfg.pin,
      });
      this.log.info('host connected', { ip: conn.ip });
      this.pushDeviceList();
      return;
    }

    // ---- client
    if (!pinOk) {
      this.pinLimiter.fail(ipKey);
      this.send(conn, { type: 'error', code: 'bad_pin', message: 'Wrong room PIN' });
      return this.closeConn(conn, 4004, 'bad pin');
    }
    if (this.cfg.pin) this.pinLimiter.succeed(ipKey);

    let deviceId = typeof msg.deviceId === 'string' && DEVICE_ID_RE.test(msg.deviceId) ? msg.deviceId : null;
    if (!deviceId) deviceId = crypto.randomBytes(12).toString('base64url');
    const kickedUntil = this.kicked.get(deviceId) || 0;
    if (kickedUntil > Date.now()) {
      this.send(conn, { type: 'kick', reason: 'You were removed by the host. Try again in a few seconds.' });
      return this.closeConn(conn, 4003, 'kicked');
    }

    // Reconnect while the old socket is not yet detected dead: replace it.
    const old = this.clients.get(deviceId);
    if (old) {
      this.clients.delete(deviceId);
      old.conn.client = null;
      this.closeConn(old.conn, 4002, 'replaced by reconnect');
    }
    if (this.clients.size >= this.cfg.maxClients) {
      this.send(conn, { type: 'room_full', max: this.cfg.maxClients, message: `Room full: ${this.cfg.maxClients} devices max. Ask the host to raise --max-clients or remove a device.` });
      this.log.warn('room full: rejected', { ip: conn.ip });
      return this.closeConn(conn, 4001, 'room full');
    }

    const stored = this.store.get(deviceId) || {};
    const ua = cleanString(msg.ua || conn.ua, 300);
    const type = cleanString(msg.capabilities?.platform, 20) || deviceTypeFromUA(ua);
    const name = cleanString(msg.name, 40) || stored.name || defaultName(type, deviceId);
    const forcedTier = stored.forcedTier ?? null;
    const tier = forcedTier ?? this.state.globalTier ?? this.initialAutoTier();
    const client = {
      conn, deviceId, name, type, ua, ip: conn.ip,
      app: msg.capabilities?.native ? (/ios/.test(type) ? 'ios' : 'android') : 'web',
      tier, forcedTier,
      selector: new TierSelector({ initialTier: tier }),
      queue: new SendQueue(QUEUE_FRAMES),
      xfadeFrom: null,
      bytesSent: 0, lastBytesSent: 0, txKbps: 0,
      framesSent: 0, lastFramesSent: 0, serverDrops: 0, lastServerDrops: 0,
      volume: clampNum(stored.volume, LIMITS.volumeMin, LIMITS.volumeMax, 1),
      muted: !!stored.muted,
      delayMs: clampNum(stored.delayMs, LIMITS.delayMin, LIMITS.delayMax, 0),
      stats: null, lastStatsAt: 0, prevStats: null,
      joinedAt: Date.now(),
      struggleSec: 0,
    };
    conn.role = 'client';
    conn.client = client;
    this.clients.set(deviceId, client);
    this.recentlyLeft.delete(deviceId);
    this.store.upsert(deviceId, { name, type, lastSeen: Date.now(), volume: client.volume, muted: client.muted, delayMs: client.delayMs, forcedTier });
    this.send(conn, {
      type: 'welcome', role: 'client', deviceId, name,
      volume: client.volume, muted: client.muted, delayMs: client.delayMs,
      targetLatencyMs: this.state.targetLatencyMs, tier, tierName: tierName(tier),
      streamState: this.streamStateName(), serverTime: serverNow(), seq: this.state.seq,
      calibration: this.state.calibration, heartbeatMs: HEARTBEAT_MS,
    });
    this.log.info('client joined', { deviceId, name, type, ip: conn.ip, tier: tierName(tier), clients: this.clients.size });
    this.pushDeviceList();
  }

  onHostControl(conn, msg) {
    const target = (id, fn) => {
      if (id === '*') { for (const c of this.clients.values()) fn(c); return; }
      const c = this.clients.get(id);
      if (c) fn(c);
      else if (typeof id === 'string' && this.store.get(id)) fn(null, id); // offline device: persist only
    };
    switch (msg.type) {
      case 'set_volume': {
        const v = clampNum(msg.volume, LIMITS.volumeMin, LIMITS.volumeMax, 1);
        target(msg.deviceId, (c, offId) => this.applyClientSetting(c, offId, { volume: v }));
        break;
      }
      case 'set_mute':
        target(msg.deviceId, (c, offId) => this.applyClientSetting(c, offId, { muted: !!msg.muted }));
        break;
      case 'set_delay': {
        const d = clampNum(msg.delayMs, LIMITS.delayMin, LIMITS.delayMax, 0);
        target(msg.deviceId, (c, offId) => this.applyClientSetting(c, offId, { delayMs: d }));
        break;
      }
      case 'rename': {
        const n = cleanString(msg.name, 40);
        if (n) target(msg.deviceId, (c, offId) => this.applyClientSetting(c, offId, { name: n }));
        break;
      }
      case 'set_tier': {
        const t = tierFromName(msg.tier);
        if (t === undefined) return;
        target(msg.deviceId, (c, offId) => {
          if (!c) return this.store.upsert(offId, { forcedTier: t });
          c.forcedTier = t;
          this.store.upsert(c.deviceId, { forcedTier: t });
          const eff = t ?? this.state.globalTier ?? c.selector.tier;
          this.setClientTier(c, eff, t === null ? 'auto' : 'forced by host');
        });
        break;
      }
      case 'set_global_tier': {
        const t = tierFromName(msg.tier);
        if (t === undefined) return;
        this.state.globalTier = t;
        for (const c of this.clients.values()) {
          if (c.forcedTier !== null) continue;
          if (t === null) { c.selector.tier = c.tier; continue; }
          this.setClientTier(c, t, 'global tier');
        }
        this.log.info('global tier', { tier: tierName(t ?? -1) });
        break;
      }
      case 'set_latency': {
        const l = clampNum(msg.latencyMs, LIMITS.latencyAutoMin, LIMITS.latencyMax, this.state.targetLatencyMs);
        this.state.autoLatency = false; // a manual choice wins until auto is switched back on
        this.applyLatency(Math.round(l), 'manual');
        break;
      }
      case 'set_auto_latency':
        this.state.autoLatency = !!msg.on;
        this.latencyCtl.current = this.state.targetLatencyMs;
        break;
      case 'resync':
        target(msg.deviceId, (c) => c && this.send(c.conn, { type: 'resync' }));
        break;
      case 'kick':
        target(msg.deviceId, (c) => c && this.kick(c));
        break;
      case 'forget_device':
        if (typeof msg.deviceId === 'string' && !this.clients.has(msg.deviceId)) {
          this.store.remove(msg.deviceId);
          this.recentlyLeft.delete(msg.deviceId);
        }
        break;
      case 'stream_state':
        if (msg.state === 'live') this.setStreaming(true);
        else if (msg.state === 'stopped') this.setStreaming(false, 'stopped');
        break;
      case 'calibration':
        this.state.calibration = !!msg.on;
        this.broadcastControl({ type: 'calibration', on: this.state.calibration });
        break;
      default:
        return;
    }
    this.pushDeviceList();
  }

  onClientControl(conn, msg) {
    const c = conn.client;
    if (!c) return;
    switch (msg.type) {
      case 'stats': this.onClientStats(c, msg); break;
      case 'set_volume': this.applyClientSetting(c, null, { volume: clampNum(msg.volume, 0, LIMITS.volumeMax, c.volume) }, false); break;
      case 'set_mute': this.applyClientSetting(c, null, { muted: !!msg.muted }, false); break;
      case 'set_delay': this.applyClientSetting(c, null, { delayMs: clampNum(msg.delayMs, LIMITS.delayMin, LIMITS.delayMax, c.delayMs) }, false); break;
      case 'rename': {
        const n = cleanString(msg.name, 40);
        if (n) this.applyClientSetting(c, null, { name: n }, false);
        break;
      }
      case 'bye':
        this.closeConn(conn, 1000, 'bye');
        break;
      default:
        this.strike(conn, 'client sent host-only message');
    }
  }

  applyClientSetting(c, offlineId, patch, echoToClient = true) {
    if (!c) { this.store.upsert(offlineId, patch); return; }
    Object.assign(c, patch);
    this.store.upsert(c.deviceId, patch);
    if (!echoToClient) { this.pushDeviceList(); return; }
    if ('volume' in patch) this.send(c.conn, { type: 'set_volume', volume: c.volume });
    if ('muted' in patch) this.send(c.conn, { type: 'set_mute', muted: c.muted });
    if ('delayMs' in patch) this.send(c.conn, { type: 'set_delay', delayMs: c.delayMs });
    if ('name' in patch) this.send(c.conn, { type: 'rename', name: c.name });
  }

  kick(c) {
    this.kicked.set(c.deviceId, Date.now() + 10000);
    this.send(c.conn, { type: 'kick', reason: 'Removed by the host.' });
    this.log.info('kicked', { deviceId: c.deviceId, name: c.name });
    this.closeConn(c.conn, 4003, 'kicked');
  }

  applyLatency(ms, why) {
    if (ms === this.state.targetLatencyMs) return;
    this.state.targetLatencyMs = ms;
    this.latencyCtl.current = ms;
    // Frames buffered for the old latency become "late" at once when it drops;
    // that is not a bad link, so tier adaptation ignores the next few seconds.
    this.latencyChangedAt = Date.now();
    this.broadcastControl({ type: 'set_latency', latencyMs: ms });
    this.log.info('target latency', { ms, why });
  }

  broadcastControl(obj) {
    const s = JSON.stringify(obj);
    for (const c of this.clients.values()) if (c.conn.ws.readyState === OPEN) c.conn.ws.send(s);
  }

  streamStateName() {
    if (!this.host) return 'waiting_host';
    return this.state.streaming ? 'live' : 'stopped';
  }

  setStreaming(on, why) {
    const was = this.state.streaming;
    this.state.streaming = on;
    if (on && !was) this.state.startedAt = Date.now();
    if (!on) this.decimator.reset();
    if (on !== was || why === 'waiting_host') {
      this.broadcastControl({ type: 'stream_state', state: on ? 'live' : (why || 'stopped'), seq: this.state.seq, targetLatencyMs: this.state.targetLatencyMs });
      this.log.info('stream state', { state: on ? 'live' : why });
    }
  }

  // ------------------------------------------------------------------ audio fan-out

  onHostFrame(conn, data) {
    let f;
    try {
      f = parseFrame(data);
    } catch (err) {
      this.metrics.invalidFrames++;
      if (!(err instanceof FrameError)) this.log.warn('frame parse failure', { err });
      return this.strike(conn, 'invalid frame');
    }
    if (f.type !== FrameType.PCM16 || f.tier !== 0 || f.channels !== 2 || f.sampleRate !== 48000) {
      this.metrics.invalidFrames++;
      return this.strike(conn, 'host frame must be tier A (48 kHz stereo PCM16)');
    }
    const t0 = performance.now();
    this.metrics.framesIn++;
    this.state.seq = f.seq;
    this.state.lastFrameAt = Date.now();
    if (!this.state.streaming) this.setStreaming(true);
    if (this.clients.size === 0) return;

    // Build each tier exactly once for this frame.
    const tierBufs = [data, null, null];
    const pcm = pcmView(f.payload);
    const mono = downmixToMono(pcm, this.monoScratch).subarray(0, f.samplesPerChannel);
    const needB = this.anyClientNeeds(1);
    if (needB) tierBufs[1] = buildFrame(1, f.seq, f.captureTimeMs, 1, 48000, mono);
    const c24 = this.decimator.process(mono); // always run so the filter state stays continuous
    if (this.anyClientNeeds(2)) tierBufs[2] = buildFrame(2, f.seq, f.captureTimeMs, 1, 24000, c24);

    for (const c of this.clients.values()) {
      if (c.xfadeFrom !== null) {
        // Seamless tier switch: send the old tier's version of this frame
        // first, then the new one; the client crossfades them in place.
        const old = tierBufs[c.xfadeFrom];
        if (old) this.enqueue(c, old);
        c.xfadeFrom = null;
      }
      const buf = tierBufs[c.tier];
      if (buf) this.enqueue(c, buf);
      this.flush(c);
    }
    const us = (performance.now() - t0) * 1000;
    this.metrics.fanoutUsAvg += 0.05 * (us - this.metrics.fanoutUsAvg);
  }

  anyClientNeeds(tier) {
    for (const c of this.clients.values()) if (c.tier === tier || c.xfadeFrom === tier) return true;
    return false;
  }

  enqueue(c, buf) {
    c.serverDrops += c.queue.push(buf);
  }

  flush(c) {
    const ws = c.conn.ws;
    if (ws.readyState !== OPEN) { c.queue.clear(); return; }
    const highWater = HIGH_WATER_FRAMES * frameBytes(c.tier);
    while (c.queue.length > 0 && ws.bufferedAmount < highWater) {
      const b = c.queue.shift();
      ws.send(b, { binary: true });
      c.bytesSent += b.length + 4;
      c.framesSent++;
      this.metrics.bytesOutTotal += b.length + 4;
    }
  }

  setClientTier(c, tier, reason) {
    if (tier === c.tier || tier === null || tier === undefined) return;
    c.xfadeFrom = c.tier;
    const from = c.tier;
    c.tier = tier;
    c.selector.tier = tier;
    this.send(c.conn, { type: 'set_tier', tier, tierName: tierName(tier), reason });
    this.log.info('tier change', { deviceId: c.deviceId, name: c.name, from: tierName(from), to: tierName(tier), reason });
  }

  // ------------------------------------------------------------------ stats & adaptation

  onClientStats(c, msg) {
    const now = Date.now();
    const s = {
      bufferMs: clampNum(msg.bufferMs, 0, 10000, 0),
      droppedFrames: clampNum(msg.droppedFrames, 0, 1e9, 0),
      underruns: clampNum(msg.underruns, 0, 1e9, 0),
      rttMs: clampNum(msg.rttMs, 0, 10000, 0),
      offsetMs: clampNum(msg.offsetMs, -1e13, 1e13, 0),
      jitterMs: clampNum(msg.jitterMs, 0, 10000, 0),
      outputLatencyMs: clampNum(msg.outputLatencyMs, 0, 2000, 0),
      rxKbps: clampNum(msg.rxKbps, 0, 100000, 0),
      framesReceived: clampNum(msg.framesReceived, 0, 1e9, 0),
      syncErrorMs: clampNum(msg.syncErrorMs, -10000, 10000, 0),
      playing: !!msg.playing,
      state: cleanString(msg.state, 20),
      transitP98Ms: Number.isFinite(msg.transitP98Ms) ? clampNum(msg.transitP98Ms, 0, 5000, null) : null,
    };
    const prev = c.stats;
    c.prevStats = prev;
    c.stats = s;
    const dt = c.lastStatsAt ? Math.min(10, Math.max(0.2, (now - c.lastStatsAt) / 1000)) : 1;
    c.lastStatsAt = now;
    if (!prev || !this.state.streaming) return;

    const expected = Math.max(1, dt * (1000 / FRAME_MS));
    const clientDrops = Math.max(0, s.droppedFrames - prev.droppedFrames);
    const srvDrops = c.serverDrops - (c.statsServerDrops ?? 0);
    c.statsServerDrops = c.serverDrops;
    const report = {
      dropRate: Math.min(1, (clientDrops + srvDrops) / expected),
      underruns: Math.max(0, s.underruns - prev.underruns),
      bufferMs: s.bufferMs,
      targetMs: this.state.targetLatencyMs,
      rttMs: s.rttMs,
    };
    c.lastReport = report;
    if (now - (this.latencyChangedAt || 0) < 3000) return;
    c.lastClass = TierSelector.classify(report);
    if (c.forcedTier !== null || this.state.globalTier !== null) return;
    const next = c.selector.update(report, now, (t) => this.canAfford(c, t));
    if (next !== null) this.setClientTier(c, next, next > c.tier ? 'auto: poor link' : 'auto: link healthy');
  }

  limitMbps() {
    return this.cfg.uplinkMbps || this.metrics.learnedLimitMbps || DEFAULT_UPLINK_MBPS;
  }

  projectedKbps() {
    let k = 0;
    for (const c of this.clients.values()) k += tierWireKbps(c.tier);
    return k;
  }

  canAfford(c, nextTier) {
    const projected = this.projectedKbps() - tierWireKbps(c.tier) + tierWireKbps(nextTier);
    return projected <= this.limitMbps() * 1000 * 0.8;
  }

  initialAutoTier() {
    const limitKbps = this.limitMbps() * 1000;
    const base = this.projectedKbps();
    if (this.clients.size < 8 && base + tierWireKbps(0) <= limitKbps * 0.6) return 0;
    if (base + tierWireKbps(1) <= limitKbps * 0.75) return 1;
    return LOWEST_TIER;
  }

  statsTick() {
    const now = serverNow();
    const dt = Math.max(0.1, (now - this.metrics.lastTick) / 1000);
    this.metrics.lastTick = now;
    const cpu = process.cpuUsage();
    const used = (cpu.user - this.metrics.lastCpu.user + cpu.system - this.metrics.lastCpu.system) / 1000;
    this.metrics.lastCpu = cpu;
    this.metrics.cpuPercent = (used / (dt * 1000)) * 100;
    this.metrics.totalKbps = ((this.metrics.bytesOutTotal - this.metrics.lastBytesOut) * 8) / 1000 / dt;
    this.metrics.lastBytesOut = this.metrics.bytesOutTotal;

    let badClients = 0;
    for (const c of this.clients.values()) {
      c.txKbps = ((c.bytesSent - c.lastBytesSent) * 8) / 1000 / dt;
      c.lastBytesSent = c.bytesSent;
      const srvDropsSec = c.serverDrops - c.lastServerDrops;
      c.lastServerDrops = c.serverDrops;
      c.serverDropsPerSec = srvDropsSec;
      if (c.lastClass === 'bad' || c.lastClass === 'severe' || srvDropsSec > 2) badClients++;
      // A client whose socket cannot even drain its queue gets downgraded even if
      // its own stats never arrive (e.g. a frozen client).
      if (this.state.streaming && srvDropsSec >= 5 && c.forcedTier === null && this.state.globalTier === null) {
        const t = c.selector.forceDowngrade(Date.now());
        if (t !== null) this.setClientTier(c, t, 'auto: send queue overflowing');
      }
      c.struggleSec = srvDropsSec >= 25 ? c.struggleSec + 1 : 0;
    }

    // Learn the usable throughput: if several clients struggle at once while we
    // push a lot, that throughput is the practical Wi-Fi limit right now.
    const totalMbps = this.metrics.totalKbps / 1000;
    if (this.clients.size >= 3 && badClients >= 2 && totalMbps > 3) {
      this.metrics.congestionEvents++;
      const prevL = this.metrics.learnedLimitMbps || Infinity;
      this.metrics.learnedLimitMbps = Math.max(2, Math.min(prevL, totalMbps * 1.05));
      this.metrics.cleanSince = now;
    } else if (badClients === 0 && this.metrics.learnedLimitMbps && totalMbps > this.metrics.learnedLimitMbps * 0.9 && now - this.metrics.cleanSince > 30000) {
      this.metrics.learnedLimitMbps = totalMbps * 1.15;
      this.metrics.cleanSince = now;
    }

    // Auto latency: the smallest shared delay the slowest device can still meet.
    if (this.state.autoLatency && this.state.streaming) {
      const transits = [];
      for (const c of this.clients.values()) {
        if (c.stats && Date.now() - c.lastStatsAt < 4000 && c.stats.transitP98Ms !== null) transits.push(c.stats.transitP98Ms);
      }
      const next = this.latencyCtl.update(transits, Date.now());
      if (next !== null) this.applyLatency(next, 'auto');
    }

    // Host stopped sending frames without saying so (tab closed, capture ended).
    if (this.state.streaming && this.host && Date.now() - this.state.lastFrameAt > 3000 && this.state.lastFrameAt) {
      this.setStreaming(false, 'paused');
    }
    for (const [id, until] of this.kicked) if (until < Date.now()) this.kicked.delete(id);
    for (const [id, ts] of this.recentlyLeft) if (Date.now() - ts > 60000) this.recentlyLeft.delete(id);
    this.pushDeviceList();
  }

  heartbeatTick() {
    const now = serverNow();
    for (const conn of this.conns) {
      if (now - conn.lastPong > DEAD_AFTER_MS) {
        this.log.info('heartbeat timeout; dropping connection', { conn: conn.id, role: conn.role, name: conn.client?.name });
        try { conn.ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      try { conn.ws.ping(); } catch { /* ignore */ }
    }
  }

  capacity() {
    const limit = this.limitMbps();
    const totalMbps = this.metrics.totalKbps / 1000;
    const projectedMbps = this.projectedKbps() / 1000;
    const load = Math.max(totalMbps, projectedMbps) / limit;
    const hints = hotspotHints();
    const hotspotMax = hints.filter((h) => h.maxClients > 0).reduce((m, h) => Math.min(m, h.maxClients), Infinity);
    const warnings = [];
    if (load > 0.9) warnings.push({ level: 'error', text: `Network load ${Math.round(load * 100)}% of the ~${limit.toFixed(0)} Mbps budget. Lower tiers or use a 5 GHz router.` });
    else if (load > 0.75) warnings.push({ level: 'warn', text: `Network load ${Math.round(load * 100)}% of the ~${limit.toFixed(0)} Mbps budget: nearing the limit.` });
    if (Number.isFinite(hotspotMax) && this.clients.size >= hotspotMax - 1) {
      warnings.push({ level: 'warn', text: `${this.clients.size} devices on a hotspot that typically allows ~${hotspotMax}. Use a router for more.` });
    }
    for (const h of hints) warnings.push({ level: 'info', text: h.text });
    const suggestLatencyMs = !this.state.autoLatency && this.clients.size > LIMITS.manyClientsThreshold && this.state.targetLatencyMs < LIMITS.latencyManyClients ? LIMITS.latencyManyClients : null;
    return {
      totalMbps, projectedMbps, limitMbps: limit,
      limitSource: this.cfg.uplinkMbps ? 'configured' : this.metrics.learnedLimitMbps ? 'measured' : 'default',
      load, clients: this.clients.size, maxClients: this.cfg.maxClients,
      cpuPercent: this.metrics.cpuPercent, rssMB: process.memoryUsage().rss / 1048576,
      fanoutUs: this.metrics.fanoutUsAvg, framesIn: this.metrics.framesIn, invalidFrames: this.metrics.invalidFrames,
      warnings, suggestLatencyMs, tierKbps: TIERS.map((t) => tierWireKbps(t.id)),
    };
  }

  deviceList() {
    const target = this.state.targetLatencyMs;
    const online = [...this.clients.values()].map((c) => {
      const s = c.stats || {};
      const fresh = c.lastStatsAt && Date.now() - c.lastStatsAt < 4000;
      // A small buffer is normal at low latency; only an (almost) empty one is "buffering".
      const buffering = !fresh || !s.playing || (this.state.streaming && s.bufferMs < 15);
      return {
        deviceId: c.deviceId, name: c.name, type: c.type, app: c.app, ip: c.ip,
        status: buffering && this.state.streaming ? 'buffering' : 'connected',
        tier: tierName(c.tier), forcedTier: c.forcedTier === null ? 'auto' : tierName(c.forcedTier),
        rttMs: s.rttMs ?? null, bufferMs: s.bufferMs ?? null, bufferHealth: s.bufferMs != null ? Math.min(1, s.bufferMs / Math.max(40, target * 0.5)) : null,
        transitP98Ms: s.transitP98Ms ?? null,
        rxKbps: s.rxKbps ?? null, txKbps: c.txKbps, droppedFrames: s.droppedFrames ?? 0, serverDrops: c.serverDrops,
        underruns: s.underruns ?? 0, jitterMs: s.jitterMs ?? null, offsetMs: s.offsetMs ?? null,
        outputLatencyMs: s.outputLatencyMs ?? null, syncErrorMs: s.syncErrorMs ?? null,
        volume: c.volume, muted: c.muted, delayMs: c.delayMs, joinedAt: c.joinedAt,
        health: c.lastClass || 'unknown', struggling: c.struggleSec > 10,
      };
    });
    const onlineIds = new Set(this.clients.keys());
    const offline = this.store.all().filter((d) => !onlineIds.has(d.deviceId)).map((d) => ({
      deviceId: d.deviceId, name: d.name, type: d.type, lastSeen: d.lastSeen,
      status: this.recentlyLeft.has(d.deviceId) ? 'disconnected' : 'available',
      volume: d.volume, muted: d.muted, delayMs: d.delayMs, forcedTier: d.forcedTier == null ? 'auto' : tierName(d.forcedTier),
    })).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)).slice(0, 50);
    return { online, offline };
  }

  pushDeviceList() {
    if (!this.host) return;
    const { online, offline } = this.deviceList();
    this.send(this.host, {
      type: 'device_list', serverTime: serverNow(), devices: online, available: offline,
      stream: { state: this.streamStateName(), seq: this.state.seq, targetLatencyMs: this.state.targetLatencyMs, globalTier: this.state.globalTier === null ? 'auto' : tierName(this.state.globalTier), calibration: this.state.calibration, autoLatency: this.state.autoLatency },
      capacity: this.capacity(),
    });
  }

  /** Snapshot for /api/stats (load-test tool). */
  snapshot() {
    return { ...this.capacity(), devices: this.deviceList().online, stream: this.streamStateName(), seq: this.state.seq, targetLatencyMs: this.state.targetLatencyMs, autoLatency: this.state.autoLatency };
  }

  shutdown() {
    clearInterval(this.heartbeat);
    clearInterval(this.ticker);
    this.broadcastControl({ type: 'stream_state', state: 'server_stopping' });
    for (const conn of this.conns) this.closeConn(conn, 1001, 'server stopping');
    this.store.saveNow();
  }
}

function buildFrame(tier, seq, captureTimeMs, channels, sampleRate, int16) {
  const buf = Buffer.allocUnsafe(HEADER_BYTES + int16.byteLength);
  writeHeader(buf, { type: FrameType.PCM16, tier, seq, captureTimeMs, channels, sampleRate });
  Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength).copy(buf, HEADER_BYTES);
  return buf;
}

function frameBytes(tier) {
  const t = TIERS[tier];
  return HEADER_BYTES + (t.sampleRate * FRAME_MS / 1000) * t.channels * 2;
}

function defaultName(type, id) {
  const label = { iphone: 'iPhone', ipad: 'iPad', android: 'Android', 'android-tablet': 'Android tablet', laptop: 'Laptop', 'android-app': 'Android', 'ios-app': 'iPhone', virtual: 'Virtual' }[type] || 'Device';
  return `${label}-${id.slice(0, 4)}`;
}
