// NTP-style clock-offset estimator. Pure module.
//
// For each ping: t0 = client send (local), t1 = server receive, t2 = server send,
// t3 = client receive (local).  offset = ((t1 - t0) + (t2 - t3)) / 2, rtt = (t3 - t0) - (t2 - t1).
// serverTime ~= localTime + offset.
//
// Strategy: keep a window of recent samples, take the median offset of the
// lowest-RTT third (those had the least queueing, so the least asymmetry), then
// low-pass smooth it so one noisy round can't move playback.

export class ClockEstimator {
  constructor({ window = 24, initialRounds = 8, alpha = 0.15, jumpMs = 60 } = {}) {
    this.window = window;
    this.initialRounds = initialRounds;
    this.alpha = alpha;
    this.jumpMs = jumpMs;
    this.reset();
  }

  reset() {
    this.samples = [];
    this.offset = 0;
    this.rtt = 0;
    this.jitter = 0;
    this.count = 0;
    this.synced = false;
    this.jumpVotes = 0;
  }

  /** Add one ping result. Returns false for impossible samples (ignored). */
  addSample(t0, t1, t2, t3) {
    if (![t0, t1, t2, t3].every(Number.isFinite)) return false;
    const rtt = (t3 - t0) - (t2 - t1);
    if (rtt < 0 || rtt > 5000 || t2 < t1) return false;
    const offset = ((t1 - t0) + (t2 - t3)) / 2;
    this.samples.push({ offset, rtt });
    if (this.samples.length > this.window) this.samples.shift();
    this.count++;

    const est = this.estimate();
    if (!this.synced) {
      // During the initial burst we take the robust estimate directly.
      this.offset = est.offset;
      if (this.count >= this.initialRounds) this.synced = true;
    } else if (Math.abs(offset - this.offset) > this.jumpMs) {
      // A real clock step (server restart, OS clock change) shows up in several
      // consecutive samples; a single outlier does not. Outliers stay in the
      // window but the median of the best samples ignores them.
      this.jumpVotes++;
      if (this.jumpVotes >= 3) {
        this.samples = this.samples.slice(-3);
        this.offset = this.estimate().offset;
        this.jumpVotes = 0;
      }
    } else {
      this.jumpVotes = 0;
      this.offset += this.alpha * (est.offset - this.offset);
    }
    this.rtt = est.rtt;
    this.jitter = est.jitter;
    return true;
  }

  /** Robust estimate from the current window (median of lowest-RTT third). */
  estimate() {
    const n = this.samples.length;
    if (n === 0) return { offset: 0, rtt: 0, jitter: 0 };
    const byRtt = [...this.samples].sort((a, b) => a.rtt - b.rtt);
    const k = Math.max(1, Math.min(n, Math.max(3, Math.ceil(n / 3))));
    const best = byRtt.slice(0, k).map((s) => s.offset).sort((a, b) => a - b);
    const offset = median(best);
    const rtts = this.samples.map((s) => s.rtt);
    const meanRtt = rtts.reduce((a, b) => a + b, 0) / n;
    const jitter = Math.sqrt(rtts.reduce((a, b) => a + (b - meanRtt) ** 2, 0) / n);
    return { offset, rtt: median([...rtts].sort((a, b) => a - b)), jitter };
  }

  toServer(localMs) { return localMs + this.offset; }
  toLocal(serverMs) { return serverMs - this.offset; }
}

export function median(sorted) {
  const n = sorted.length;
  if (n === 0) return 0;
  const m = n >> 1;
  return n % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

/**
 * Ping scheduler: 8 quick initial rounds, then one ping every 3-5 s with a
 * random phase so that 20 clients never ping at the same instant.
 */
export function nextPingDelayMs(roundsDone, initialRounds = 8, rand = Math.random) {
  if (roundsDone < initialRounds) return 40 + rand() * 30;
  return 3000 + rand() * 2000;
}
