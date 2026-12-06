// Simulated network link for virtual clients: one-way base latency, random
// jitter and random loss. Delivery order is preserved (WebSocket runs on TCP),
// so jitter shows up as bunching, exactly like Wi-Fi retransmissions do.

export class SimLink {
  constructor({ latencyMs = 5, jitterMs = 10, lossPct = 0, rand = Math.random } = {}) {
    this.latencyMs = latencyMs;
    this.jitterMs = jitterMs;
    this.loss = lossPct / 100;
    this.rand = rand;
    this.lastDelivery = 0;
    this.lost = 0;
  }

  /** Spiky jitter: mostly small, sometimes large (Wi-Fi retries/power save). */
  delay() {
    const r = this.rand();
    const j = r < 0.9 ? this.rand() * this.jitterMs * 0.5 : this.jitterMs * (0.5 + this.rand() * 1.5);
    return this.latencyMs + j;
  }

  /** Schedule `fn` after the simulated one-way delay, keeping FIFO order. */
  deliver(fn, { droppable = false } = {}) {
    if (droppable && this.loss > 0 && this.rand() < this.loss) {
      this.lost++;
      return;
    }
    const now = performance.now();
    const at = Math.max(now + this.delay(), this.lastDelivery);
    this.lastDelivery = at;
    setTimeout(fn, Math.max(0, at - now));
  }
}
