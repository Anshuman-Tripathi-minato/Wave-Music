// Minimal MQTT 3.1.1 client over WebSocket (QoS 0 only), used purely as a
// public "introduction" relay for WebRTC handshakes. No dependency; works in
// browsers and in Node (pass the `ws` WebSocket class as `WebSocketImpl`).

const enc = new TextEncoder();
const dec = new TextDecoder();

function varint(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}

function str(s) {
  const b = enc.encode(s);
  return [b.length >> 8, b.length & 0xff, ...b];
}

function packet(header, body) {
  const u = new Uint8Array(1 + varint(body.length).length + body.length);
  const len = varint(body.length);
  u[0] = header;
  u.set(len, 1);
  u.set(body, 1 + len.length);
  return u;
}

export class MqttClient extends EventTarget {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, keepalive = 30, clientId } = {}) {
    super();
    this.url = url;
    this.WS = WebSocketImpl;
    this.keepalive = keepalive;
    this.clientId = clientId || 'wave-' + Math.random().toString(36).slice(2, 12);
    this.connected = false;
    this.subs = new Set();
    this.packetId = 1;
    this.buf = new Uint8Array(0);
    this.closedByUser = false;
    this.retry = 0;
  }

  /** Resolves when CONNACK arrives; rejects after `timeoutMs`. Reconnects on its own afterwards. */
  connect(timeoutMs = 6000) {
    this.closedByUser = false;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { reject(new Error('mqtt timeout ' + this.url)); try { this.ws?.close(); } catch { /* ignore */ } }, timeoutMs);
      this.once('connected', () => { clearTimeout(t); resolve(this); });
      this.open();
    });
  }

  once(type, fn) {
    const h = (e) => { this.removeEventListener(type, h); fn(e); };
    this.addEventListener(type, h);
  }

  open() {
    let ws;
    try {
      ws = new this.WS(this.url, 'mqtt');
    } catch (err) {
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      const body = [...str('MQTT'), 4, 0x02, this.keepalive >> 8, this.keepalive & 0xff, ...str(this.clientId)];
      ws.send(packet(0x10, body));
    };
    ws.onmessage = (ev) => this.onData(new Uint8Array(ev.data));
    ws.onclose = () => {
      const was = this.connected;
      this.connected = false;
      clearInterval(this.pinger);
      if (was) this.dispatchEvent(new Event('disconnected'));
      if (!this.closedByUser) this.scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  scheduleReconnect() {
    if (this.closedByUser) return;
    this.retry++;
    const d = Math.min(15000, 1000 * 2 ** Math.min(this.retry, 4)) * (0.7 + Math.random() * 0.6);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.open(), d);
  }

  onData(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    for (;;) {
      if (this.buf.length < 2) return;
      let mult = 1;
      let len = 0;
      let i = 1;
      let b;
      do {
        if (i >= this.buf.length) return;
        b = this.buf[i++];
        len += (b & 127) * mult;
        mult *= 128;
      } while (b & 128);
      if (this.buf.length < i + len) return;
      const type = this.buf[0] >> 4;
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.slice(i + len);
      this.onPacket(type, body);
    }
  }

  onPacket(type, body) {
    if (type === 2) { // CONNACK
      if (body[1] !== 0) return;
      this.connected = true;
      this.retry = 0;
      for (const t of this.subs) this.sendSubscribe(t);
      clearInterval(this.pinger);
      this.pinger = setInterval(() => this.raw(new Uint8Array([0xc0, 0])), (this.keepalive * 1000) / 2);
      this.dispatchEvent(new Event('connected'));
    } else if (type === 3) { // PUBLISH (QoS 0)
      const tlen = (body[0] << 8) | body[1];
      const topic = dec.decode(body.subarray(2, 2 + tlen));
      const payload = dec.decode(body.subarray(2 + tlen));
      this.dispatchEvent(new CustomEvent('message', { detail: { topic, payload } }));
    }
  }

  raw(u8) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(u8);
  }

  subscribe(topic) {
    this.subs.add(topic);
    if (this.connected) this.sendSubscribe(topic);
  }

  sendSubscribe(topic) {
    const id = this.packetId++ & 0xffff || 1;
    this.raw(packet(0x82, [id >> 8, id & 0xff, ...str(topic), 0]));
  }

  publish(topic, message) {
    if (!this.connected) return false;
    this.raw(packet(0x30, [...str(topic), ...enc.encode(message)]));
    return true;
  }

  close() {
    this.closedByUser = true;
    clearInterval(this.pinger);
    clearTimeout(this.reconnectTimer);
    try { this.raw(new Uint8Array([0xe0, 0])); this.ws?.close(); } catch { /* ignore */ }
  }
}

/** Free public MQTT-over-WebSocket brokers. Wave connects to several at once and de-duplicates. */
export const PUBLIC_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];
