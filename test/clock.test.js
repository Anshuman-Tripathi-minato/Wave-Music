import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClockEstimator, nextPingDelayMs } from '../web/shared/clock.js';

function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** Simulate one ping with given true offset, base one-way delay and random queueing jitter. */
function ping(est, localNow, trueOffset, baseMs, jitterMs, r, asymmetric = true) {
  const up = baseMs + r() * jitterMs * (asymmetric ? 2 : 1);
  const down = baseMs + r() * jitterMs;
  const t0 = localNow;
  const t1 = t0 + up + trueOffset;
  const t2 = t1 + 0.05;
  const t3 = t2 - trueOffset + down;
  est.addSample(t0, t1, t2, t3);
}

test('converges within 2 ms on a quiet LAN after the 8 initial rounds', () => {
  const r = rng(1);
  const est = new ClockEstimator();
  const trueOffset = 123456.789;
  for (let i = 0; i < 8; i++) ping(est, i * 50, trueOffset, 2, 1, r);
  assert.ok(est.synced);
  assert.ok(Math.abs(est.offset - trueOffset) < 2, `err ${est.offset - trueOffset}`);
});

test('stays within 5 ms under heavy asymmetric jitter (Wi-Fi with 40 ms spikes)', () => {
  const r = rng(7);
  const est = new ClockEstimator();
  const trueOffset = -5000;
  let worst = 0;
  for (let i = 0; i < 200; i++) {
    const spike = r() < 0.2 ? 40 : 4;
    ping(est, i * 4000, trueOffset, 3, spike, r);
    if (i > 10) worst = Math.max(worst, Math.abs(est.offset - trueOffset));
  }
  assert.ok(worst < 5, `worst error ${worst.toFixed(2)} ms`);
});

test('a single outlier does not move the estimate; a real clock step does', () => {
  const r = rng(3);
  const est = new ClockEstimator();
  for (let i = 0; i < 20; i++) ping(est, i * 100, 1000, 2, 1, r);
  const before = est.offset;
  est.addSample(5000, 5000 + 1000 + 500, 5000 + 1000 + 500.1, 5000 + 1); // bogus: impossible 500 ms skew, tiny rtt
  assert.ok(Math.abs(est.offset - before) < 1, 'outlier ignored');
  for (let i = 0; i < 5; i++) ping(est, 10000 + i * 100, 3000, 2, 1, r); // server restarted with new clock
  assert.ok(Math.abs(est.offset - 3000) < 3, `stepped to ${est.offset}`);
});

test('rejects impossible samples', () => {
  const est = new ClockEstimator();
  assert.equal(est.addSample(10, 5, 4, 20), false); // t2 < t1
  assert.equal(est.addSample(10, 5, 6, 5), false); // negative rtt
  assert.equal(est.addSample(NaN, 1, 2, 3), false);
  assert.equal(est.count, 0);
});

test('ping schedule: fast initial burst, then 3-5 s with random phase', () => {
  for (let i = 0; i < 8; i++) assert.ok(nextPingDelayMs(i) < 100);
  const delays = Array.from({ length: 1000 }, () => nextPingDelayMs(20));
  assert.ok(delays.every((d) => d >= 3000 && d <= 5000));
  const distinct = new Set(delays.map((d) => Math.round(d / 50)));
  assert.ok(distinct.size > 30, 'spread out so clients do not ping together');
});
