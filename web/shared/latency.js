// Auto latency: picks the smallest shared playout delay that every device can
// still meet. Pure module.
//
// Each device measures "transit" for every frame it receives:
//   transit = (time the frame is ready to play, server clock) - hostCaptureTime
// which includes host encode, network, retransmits/redundancy and decode.
// It reports the 98th percentile over the last ~10 s. All devices must share
// one latency to stay in sync, so the target is:
//   target = max over devices (transitP98) + safety margin
// Increases apply at once (a device about to starve matters more than a few
// ms); decreases are small steps after a quiet period, so the drift
// controller slews them in without a resync. The very first convergence
// from the starting default (after 4 s of steady data) is a single jump,
// so the one audible skip happens right after joining.

export class LatencyController {
  constructor({ minMs = 60, maxMs = 2000, marginMs = 35, stepDownMs = 15, quietMs = 8000, stepEveryMs = 3000, initialMs = 400, firstQuietMs = 4000 } = {}) {
    this.firstQuietMs = firstQuietMs;
    this.minMs = minMs;
    this.maxMs = maxMs;
    this.marginMs = marginMs;
    this.stepDownMs = stepDownMs;
    this.quietMs = quietMs;
    this.stepEveryMs = stepEveryMs;
    this.current = initialMs;
    this.lowSince = null;
    this.lastStep = -Infinity;
    this.settled = false; // first convergence from the default is one jump
  }

  /** Latency needed by the worst device (null if nobody reported yet). */
  required(transits) {
    const valid = transits.filter((t) => Number.isFinite(t) && t >= 0);
    if (!valid.length) return null;
    const need = Math.max(...valid) + this.marginMs;
    return Math.min(this.maxMs, Math.max(this.minMs, Math.ceil(need / 10) * 10));
  }

  /**
   * Feed the devices' transitP98 values (ms) about once per second.
   * Returns the new target if it changed, else null.
   */
  update(transits, nowMs) {
    const need = this.required(transits);
    if (need === null) return null;
    if (need > this.current) {
      // Jump up straight away, with a little extra headroom to avoid see-sawing.
      this.current = Math.min(this.maxMs, need + 10);
      this.settled = true;
      this.lowSince = null;
      this.lastStep = nowMs;
      return this.current;
    }
    if (need < this.current) {
      if (this.lowSince === null) this.lowSince = nowMs;
      if (nowMs - this.lowSince >= (this.settled ? this.quietMs : this.firstQuietMs) && nowMs - this.lastStep >= this.stepEveryMs) {
        this.current = this.settled ? Math.max(need, this.current - this.stepDownMs) : need;
        this.settled = true;
        this.lastStep = nowMs;
        return this.current;
      }
    } else {
      this.lowSince = null;
    }
    return null;
  }
}

/** Rolling percentile of recent transit samples (fixed-size ring). */
export class TransitTracker {
  constructor(size = 500) {
    this.buf = new Float64Array(size);
    this.n = 0;
    this.i = 0;
  }

  add(ms) {
    if (!Number.isFinite(ms)) return;
    this.buf[this.i] = ms;
    this.i = (this.i + 1) % this.buf.length;
    if (this.n < this.buf.length) this.n++;
  }

  percentile(p = 0.98) {
    if (this.n < 20) return null;
    const a = Array.from(this.buf.subarray(0, this.n)).sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor(p * a.length))];
  }

  reset() {
    this.n = 0;
    this.i = 0;
  }
}
