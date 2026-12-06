// Capture timestamps for 20 ms blocks. Pure module.
//
// Timestamps advance exactly 20 ms per block (the sound card's clock is the
// reference), anchored to the shared clock when capture starts. A slow slew
// keeps them aligned with that clock if the sound card drifts: the minimum
// observed lag over 2 s windows must stay where it started. A stall longer
// than 1.5 s starts a fresh timeline.

import { FRAME_MS } from './protocol.js';

export class CaptureStamper {
  constructor(nowFn) {
    this.now = nowFn;
    this.reset();
  }

  reset() {
    this.anchor = null;
    this.seqBase = 0;
    this.lagMin = Infinity;
    this.lagBaseline = null;
    this.lagCount = 0;
  }

  /** Returns { seq, captureTimeMs } for block `index` (a running counter from the capture worklet). */
  stamp(index, inputLatencyMs = 0) {
    const now = this.now();
    if (!this.anchor) {
      this.anchor = { server: now - FRAME_MS - inputLatencyMs, index };
      // seq derived from time keeps increasing across restarts and page reloads.
      this.seqBase = (Math.floor(this.anchor.server / FRAME_MS) - index) >>> 0;
      this.lagMin = Infinity;
      this.lagBaseline = null;
      this.lagCount = 0;
    }
    const ts = this.anchor.server + (index - this.anchor.index) * FRAME_MS;
    const lag = now - ts;
    if (lag > 1500 || lag < -50) {
      this.anchor = null;
      return this.stamp(index, inputLatencyMs);
    }
    this.lagMin = Math.min(this.lagMin, lag);
    if (++this.lagCount >= 100) {
      if (this.lagBaseline === null) this.lagBaseline = this.lagMin;
      else this.anchor.server += Math.max(-2, Math.min(2, this.lagMin - this.lagBaseline));
      this.lagMin = Infinity;
      this.lagCount = 0;
    }
    return { seq: (this.seqBase + index) >>> 0, captureTimeMs: ts };
  }
}
