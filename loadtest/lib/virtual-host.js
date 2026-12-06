// Virtual host: syncs its clock with the server and streams a 48 kHz stereo
// test tone as Tier A frames every 20 ms on a drift-free schedule, exactly
// like the Host Page does.

import WebSocket from 'ws';
import { ClockEstimator } from '../../web/shared/clock.js';
import { encodeFrame, FRAME_MS } from '../../web/shared/protocol.js';

export class VirtualHost {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.clock = new ClockEstimator();
    this.sent = 0;
    this.running = false;
  }

  async start() {
    this.ws = new WebSocket(this.wsUrl, { perMessageDeflate: false });
    await new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej); });
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const m = JSON.parse(data.toString());
      if (m.type === 'clock_pong') this.clock.addSample(m.t0, m.t1, m.t2, performance.now());
    });
    this.ws.send(JSON.stringify({ type: 'hello', role: 'host', name: 'loadtest-host' }));
    for (let i = 0; i < 10; i++) {
      this.ws.send(JSON.stringify({ type: 'clock_ping', id: i + 1, t0: performance.now() }));
      await new Promise((r) => setTimeout(r, 30));
    }
    this.ws.send(JSON.stringify({ type: 'stream_state', state: 'live' }));
    this.running = true;
    this.t0 = performance.now();
    this.serverT0 = this.clock.toServer(this.t0);
    this.seqBase = Math.floor(this.serverT0 / FRAME_MS) >>> 0;
    this.index = 0;
    this.phase = 0;
    this.loop();
  }

  loop() {
    if (!this.running) return;
    const now = performance.now();
    // Send every frame whose capture period has finished (catch up after timer lateness).
    while (this.t0 + (this.index + 1) * FRAME_MS <= now) {
      const pcm = new Int16Array(960 * 2);
      for (let i = 0; i < 960; i++) {
        const v = Math.round(8000 * Math.sin(this.phase));
        this.phase += (2 * Math.PI * 440) / 48000;
        pcm[2 * i] = v;
        pcm[2 * i + 1] = v;
      }
      const frame = encodeFrame({
        tier: 0, seq: (this.seqBase + this.index) >>> 0, captureTimeMs: this.serverT0 + this.index * FRAME_MS,
        channels: 2, sampleRate: 48000, payload: pcm,
      });
      this.ws.send(frame);
      this.sent++;
      this.index++;
    }
    const next = this.t0 + (this.index + 1) * FRAME_MS - performance.now();
    this.timer = setTimeout(() => this.loop(), Math.max(1, next));
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    try { this.ws.close(); } catch { /* ignore */ }
  }
}
