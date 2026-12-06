// Drift controller: turns "where playback is" vs "where it should be" into a
// tiny playback-rate correction (resampling), capped at +/-0.4 %, so devices
// whose audio clocks run slightly fast or slow stay locked without clicks.
// Large errors (after a stall, delay change or clock step) request a hard resync.
// Pure module.

export class DriftController {
  constructor({ maxRatePpm = 4000, kp = 0.0004, deadbandMs = 1.0, hardResyncMs = 40, smoothing = 0.2 } = {}) {
    this.maxRate = maxRatePpm / 1e6; // 0.004 = 0.4 %
    this.kp = kp; // rate change per ms of error (0.0004 -> 10 ms error = 0.4 %)
    this.deadbandMs = deadbandMs;
    this.hardResyncMs = hardResyncMs;
    this.smoothing = smoothing;
    this.reset();
  }

  reset() {
    this.errMs = 0;
    this.rate = 1;
    this.hardResyncs = 0;
  }

  /**
   * errorMs > 0 means playback is LATE (scheduled after the ideal time):
   * speed up (rate > 1). errorMs < 0 means EARLY: slow down.
   * Returns { rate, hardResync }.
   */
  update(errorMs) {
    if (!Number.isFinite(errorMs)) return { rate: this.rate, hardResync: false };
    if (Math.abs(errorMs) > this.hardResyncMs) {
      this.hardResyncs++;
      this.errMs = 0;
      this.rate = 1;
      return { rate: 1, hardResync: true };
    }
    this.errMs += this.smoothing * (errorMs - this.errMs);
    const e = Math.abs(this.errMs) <= this.deadbandMs ? 0 : this.errMs - Math.sign(this.errMs) * this.deadbandMs;
    const target = 1 + clamp(this.kp * e, -this.maxRate, this.maxRate);
    // Slew-limit rate changes so the pitch never wobbles audibly.
    const maxStep = this.maxRate / 4;
    this.rate += clamp(target - this.rate, -maxStep, maxStep);
    return { rate: this.rate, hardResync: false };
  }
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
