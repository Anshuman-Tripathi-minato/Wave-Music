// Serverless signaling for Wave's internet mode.
//
// Devices only need to swap a WebRTC offer/answer once. We pass those through
// free public MQTT brokers (several at once, de-duplicated), end-to-end
// encrypted with AES-GCM using a key that exists only in the room link's
// #fragment (browsers never send the fragment to any server). After the
// handshake, audio flows directly device-to-device; the brokers see only
// random-looking ciphertext on a random topic, and nothing is stored.

import { MqttClient, PUBLIC_BROKERS } from './mqtt.js';

const te = new TextEncoder();
const td = new TextDecoder();

export function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64url(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export function randomId(bytes = 8) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A new room: public id (topic seed) + secret (encryption key seed). */
export function newRoom() {
  return { id: randomId(6), secret: randomId(16) };
}

/** Reads `#r=<id>.<secret>` from a link or hash. */
export function parseRoom(text) {
  const m = /[#&?]r=([A-Za-z0-9_-]{6,32})\.([A-Za-z0-9_-]{16,64})/.exec(text || '');
  return m ? { id: m[1], secret: m[2] } : null;
}

export function roomHash(room) {
  return `#r=${room.id}.${room.secret}`;
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(text)));
}

export class SignalChannel extends EventTarget {
  constructor({ room, peerId, brokers = PUBLIC_BROKERS, WebSocketImpl } = {}) {
    super();
    this.room = room;
    this.peerId = peerId;
    this.brokers = brokers;
    this.WebSocketImpl = WebSocketImpl;
    this.clients = [];
    this.seen = new Map();
    this.closed = false;
  }

  get connectedCount() {
    return this.clients.filter((c) => c.connected).length;
  }

  /** Resolves once at least one broker is connected (rejects if none within the timeout). */
  async start(timeoutMs = 10000) {
    if (!globalThis.crypto?.subtle) throw new Error('This page must be opened over https:// (secure context) for encrypted signaling.');
    const keyBytes = await sha256(`wave-key:${this.room.secret}`);
    this.key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const topicBytes = await sha256(`wave-topic:${this.room.id}:${this.room.secret}`);
    this.topic = `wavemusic/v1/${b64url(topicBytes.subarray(0, 18))}`;

    const opts = this.WebSocketImpl ? { WebSocketImpl: this.WebSocketImpl } : {};
    this.clients = this.brokers.map((url) => new MqttClient(url, opts));
    for (const c of this.clients) {
      c.subscribe(this.topic);
      c.addEventListener('message', (e) => this.onRaw(e.detail.payload));
      c.addEventListener('connected', () => this.dispatchEvent(new CustomEvent('brokers', { detail: this.connectedCount })));
      c.addEventListener('disconnected', () => this.dispatchEvent(new CustomEvent('brokers', { detail: this.connectedCount })));
    }
    const attempts = this.clients.map((c) => c.connect(timeoutMs));
    try {
      await Promise.any(attempts);
    } catch {
      throw new Error('Could not reach any public relay. Check the internet connection (some school/office networks block them).');
    }
    attempts.forEach((p) => p.catch(() => {})); // the others keep retrying in the background
  }

  /** Encrypt and publish on every connected broker. `to` targets one peer. */
  async send(msg) {
    const body = { ...msg, from: this.peerId, mid: randomId(6), ts: Date.now() };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, te.encode(JSON.stringify(body))));
    const packed = new Uint8Array(12 + ct.length);
    packed.set(iv);
    packed.set(ct, 12);
    const text = b64url(packed);
    let sent = 0;
    for (const c of this.clients) if (c.publish(this.topic, text)) sent++;
    return sent;
  }

  async onRaw(text) {
    if (this.closed || typeof text !== 'string' || text.length > 40000) return;
    let msg;
    try {
      const packed = unb64url(text);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.subarray(0, 12) }, this.key, packed.subarray(12));
      msg = JSON.parse(td.decode(pt));
    } catch {
      return; // not ours / tampered
    }
    if (!msg || typeof msg !== 'object' || typeof msg.kind !== 'string') return;
    if (msg.from === this.peerId) return;
    if (msg.to && msg.to !== this.peerId) return;
    if (this.seen.has(msg.mid)) return; // same message via another broker
    this.seen.set(msg.mid, Date.now());
    if (this.seen.size > 500) this.seen.delete(this.seen.keys().next().value);
    // Device clocks differ, so only reject clearly stale replays.
    if (Math.abs(Date.now() - (msg.ts || 0)) > 10 * 60 * 1000) return;
    this.dispatchEvent(new CustomEvent('message', { detail: msg }));
  }

  close() {
    this.closed = true;
    for (const c of this.clients) c.close();
  }
}

// ------------------------------------------------------------------ WebRTC config

const DEFAULT_ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

/**
 * ICE servers: public STUN by default. A TURN relay can be added without code
 * changes by saving JSON in localStorage['wave.iceServers'] on every device,
 * e.g. [{"urls":"turn:example.com:3478","username":"u","credential":"p"}].
 */
export function rtcConfig() {
  let extra = [];
  try {
    const raw = localStorage.getItem('wave.iceServers');
    if (raw) extra = JSON.parse(raw);
  } catch { /* ignore */ }
  return { iceServers: [...DEFAULT_ICE, ...(Array.isArray(extra) ? extra : [])], bundlePolicy: 'max-bundle' };
}

/** Audio and clock pings: never retransmit (a late packet is useless), never wait for order. */
export const LOSSY = { ordered: false, maxRetransmits: 0 };

/**
 * Wait until ICE gathering finishes so one SDP carries every candidate. Stops
 * early once a public (srflx) candidate has been found and 300 ms passed, or
 * after `ms` in any case: an unreachable STUN server must not delay joining.
 */
export function gatherComplete(pc, ms = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let early = null;
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      clearTimeout(early);
      pc.removeEventListener('icegatheringstatechange', check);
      pc.removeEventListener('icecandidate', onCand);
      resolve();
    }
    function check() { if (pc.iceGatheringState === 'complete') done(); }
    function onCand(e) {
      if (!early && e.candidate && / typ srflx /.test(e.candidate.candidate)) early = setTimeout(done, 300);
    }
    pc.addEventListener('icegatheringstatechange', check);
    pc.addEventListener('icecandidate', onCand);
  });
}

/**
 * Audio messages carry the newest frame plus the previous one, so a single
 * lost packet costs nothing: [u8 count] then per frame [u16 length][frame].
 */
export function packBundle(frames) {
  let total = 1;
  for (const f of frames) total += 2 + f.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out[0] = frames.length;
  let o = 1;
  for (const f of frames) {
    dv.setUint16(o, f.byteLength, true);
    out.set(f, o + 2);
    o += 2 + f.byteLength;
  }
  return out;
}

export function unpackBundle(buf) {
  const u8 = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out = [];
  const n = u8[0] || 0;
  let o = 1;
  for (let i = 0; i < n && o + 2 <= u8.byteLength; i++) {
    const len = dv.getUint16(o, true);
    if (o + 2 + len > u8.byteLength) break;
    out.push(u8.subarray(o + 2, o + 2 + len));
    o += 2 + len;
  }
  return out;
}

/** "direct (same network)", "direct (internet)" or "relay", from the selected ICE pair. */
export async function connectionKind(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
    if (!pair) return { kind: '–', rttMs: null };
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    const types = [local?.candidateType, remote?.candidateType];
    const kind = types.includes('relay') ? 'relay' : types.every((t) => t === 'host') ? 'direct (same network)' : 'direct (internet)';
    return { kind, rttMs: pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null };
  } catch {
    return { kind: '–', rttMs: null };
  }
}
