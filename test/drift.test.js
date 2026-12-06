import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DriftController } from '../web/shared/drift.js';

test('locks onto a device clock that runs 300 ppm fast, with rate inside +/-0.4 %', () => {
  // Model: each 20 ms frame, the device consumes 20*(1+300e-6)/rate ms of the
  // timeline. error = how far playback lags behind the ideal position.
  const dc = new DriftController();
  let err = 0;
  let maxRate = 0;
  for (let i = 0; i < 3000; i++) {
    const { rate, hardResync } = dc.update(err);
    assert.equal(hardResync, false);
    maxRate = Math.max(maxRate, Math.abs(rate - 1));
    // A fast device clock makes each frame end early: playback drifts ahead (err < 0)
    // unless the controller slows it down to rate ~= 1 - 300e-6.
    err += (20 * (1 - 300e-6)) / rate - 20;
  }
  assert.ok(Math.abs(err) < 3, `residual error ${err.toFixed(2)} ms`);
  assert.ok(maxRate <= 0.004 + 1e-9, `rate ${maxRate}`);
});

test('pulls a 15 ms offset back to within the deadband without exceeding the cap', () => {
  const dc = new DriftController();
  let err = 15;
  for (let i = 0; i < 2000; i++) {
    const { rate } = dc.update(err);
    assert.ok(Math.abs(rate - 1) <= 0.004 + 1e-9);
    // Playing faster than real time eats into the lag.
    err -= 20 * (1 - 1 / rate);
  }
  assert.ok(Math.abs(err) < 1.5, `residual ${err}`);
});

test('large errors request a hard resync instead of slewing', () => {
  const dc = new DriftController();
  const r = dc.update(120);
  assert.equal(r.hardResync, true);
  assert.equal(r.rate, 1);
  assert.equal(dc.hardResyncs, 1);
});

test('rate changes are slew-limited (no audible pitch jumps)', () => {
  const dc = new DriftController();
  let prev = 1;
  for (let i = 0; i < 50; i++) {
    const { rate } = dc.update(i % 2 ? 30 : -30);
    assert.ok(Math.abs(rate - prev) <= 0.001 + 1e-9);
    prev = rate;
  }
});
