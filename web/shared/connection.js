// Browser WebSocket connection to the Wave server: hello/welcome, clock sync
// with random-phase pings, liveness watchdog, and reconnect with exponential
// backoff + jitter. The clock is re-synced from scratch after every reconnect.

import { ClockEstimator, nextPingDelayMs } from './clock.js';
import { parseControl } from './protocol.js';

const FATAL_CODES = new Set([4001, 4003, 4004, 4005, 4006, 4007]);

export class WaveConnection extends EventTarget {
  constructor({ url, hello, initialRounds = 8 }) {
    super();
    this.url = url || defaultWsUrl();
    this.helloFn = typeof hello === 'function' ? hello : () => hello;
    this.clock = new ClockEstimator({ initialRounds });
    this.ws = null;
    this.state = 'idle'; // idle | connecting | open | closed
    this.attempt = 0;
    this.pingRounds = 0;
    this.pingId = 0;
    this.pending = new Map();
    this.lastRx = 0;
    this.rxBytes = 0;
    this.stopped = true;
    this.timers = new Set();
    this.welcome = null;
    this.fatal = null;
  }

  start() {
    this.stopped = false;
    this.fatal = null;
    this.connect();
  }

  stop(sendBye = true) {
    this.stopped = true;
    if (sendBye) this.send({ type: 'bye' });
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) setTimeout(() => { try { ws.close(1000, 'leave'); } catch { /* ignore */ } }, 50);
    this.setState('closed');
  }

  get synced() { return this.clock.synced; }
  serverNow() { return this.clock.toServer(performance.now()); }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  sendBinary(buf) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(buf);
      return true;
    }
    return false;
  }

  get bufferedAmount() { return this.ws ? this.ws.bufferedAmount : 0; }

  // ------------------------------------------------------------ internals

  setState(s, detail = {}) {
    this.state = s;
    this.dispatchEvent(new CustomEvent('state', { detail: { state: s, ...detail } }));
  }

  timer(fn, ms) {
    const id = setTimeout(() => { this.timers.delete(id); fn(); }, ms);
    this.timers.add(id);
    return id;
  }

  interval(fn, ms) {
    const id = setInterval(fn, ms);
    this.timers.add(id);
    return id;
  }

  clearTimers() {
    for (const id of this.timers) { clearTimeout(id); clearInterval(id); }
    this.timers.clear();
  }

  connect() {
    if (this.stopped) return;
    this.clearTimers();
    this.setState('connecting', { attempt: this.attempt });
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.scheduleReconnect(String(err));
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.clock.reset();
      this.pingRounds = 0;
      this.pending.clear();
      this.lastRx = performance.now();
      ws.send(JSON.stringify(this.helloFn()));
      this.ping();
      // Watchdog: the server pings every 1.5 s and streams audio, so 6 s of
      // silence means the link is dead even if the socket has not noticed.
      this.interval(() => {
        if (performance.now() - this.lastRx > 6000) {
          try { ws.close(4100, 'watchdog'); } catch { /* ignore */ }
        }
      }, 1000);
    };
    ws.onmessage = (ev) => {
      this.lastRx = performance.now();
      if (typeof ev.data === 'string') {
        this.rxBytes += ev.data.length;
        const msg = parseControl(ev.data);
        if (!msg) return;
        this.onControl(msg);
      } else {
        this.rxBytes += ev.data.byteLength;
        this.dispatchEvent(new CustomEvent('frame', { detail: ev.data }));
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      if (FATAL_CODES.has(ev.code)) {
        this.fatal = this.fatal || { code: ev.code, reason: ev.reason };
        this.stopped = true;
        this.setState('closed', { fatal: this.fatal });
        return;
      }
      this.scheduleReconnect(ev.reason || `closed (${ev.code})`);
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  scheduleReconnect(reason) {
    if (this.stopped) return;
    this.attempt++;
    const base = Math.min(10000, 500 * 2 ** Math.min(this.attempt - 1, 5));
    const delay = base * (0.7 + Math.random() * 0.6);
    this.setState('reconnecting', { attempt: this.attempt, delayMs: delay, reason });
    this.timer(() => this.connect(), delay);
  }

  ping() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const id = ++this.pingId;
    const t0 = performance.now();
    this.pending.set(id, t0);
    if (this.pending.size > 20) this.pending.delete(this.pending.keys().next().value);
    this.ws.send(JSON.stringify({ type: 'clock_ping', id, t0 }));
    this.timer(() => this.ping(), nextPingDelayMs(this.pingRounds, this.clock.initialRounds));
  }

  onControl(msg) {
    if (msg.type === 'clock_pong') {
      const t3 = performance.now();
      const t0 = this.pending.get(msg.id);
      if (t0 === undefined || t0 !== msg.t0) return;
      this.pending.delete(msg.id);
      const wasSynced = this.clock.synced;
      if (this.clock.addSample(t0, msg.t1, msg.t2, t3)) this.pingRounds++;
      if (!wasSynced && this.clock.synced) this.dispatchEvent(new CustomEvent('synced'));
      return;
    }
    if (msg.type === 'welcome') {
      this.welcome = msg;
      this.setState('open', { welcome: msg });
    }
    if (msg.type === 'kick' || msg.type === 'room_full' || (msg.type === 'error' && msg.code !== 'host_replaced')) {
      this.fatal = { code: msg.type, reason: msg.message || msg.reason || msg.type, msg };
    }
    this.dispatchEvent(new CustomEvent('message', { detail: msg }));
  }
}

export function defaultWsUrl() {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/ws`;
}

export function getDeviceId(key = 'wave.deviceId') {
  let id = null;
  try { id = localStorage.getItem(key); } catch { /* private mode */ }
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    try { localStorage.setItem(key, id); } catch { /* ignore */ }
  }
  return id;
}
