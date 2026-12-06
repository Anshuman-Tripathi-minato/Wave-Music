// Token-bucket rate limiter, plus a per-IP failed-PIN limiter.

export class TokenBucket {
  constructor(ratePerSec, burst, now = Date.now()) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.last = now;
    this.rejected = 0;
  }

  take(n = 1, now = Date.now()) {
    const dt = (now - this.last) / 1000;
    this.last = now;
    this.tokens = Math.min(this.burst, this.tokens + dt * this.rate);
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    this.rejected++;
    return false;
  }
}

export class FailureLimiter {
  constructor({ maxFailures = 5, windowMs = 60000, blockMs = 60000 } = {}) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.blockMs = blockMs;
    this.map = new Map();
  }

  isBlocked(key, now = Date.now()) {
    const e = this.map.get(key);
    return !!(e && e.blockedUntil > now);
  }

  fail(key, now = Date.now()) {
    let e = this.map.get(key);
    if (!e || now - e.first > this.windowMs) e = { first: now, count: 0, blockedUntil: 0 };
    e.count++;
    if (e.count >= this.maxFailures) e.blockedUntil = now + this.blockMs;
    this.map.set(key, e);
    if (this.map.size > 1000) this.map.delete(this.map.keys().next().value);
  }

  succeed(key) {
    this.map.delete(key);
  }
}
