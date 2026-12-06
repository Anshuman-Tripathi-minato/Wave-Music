import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LatencyController, TransitTracker } from '../web/shared/latency.js';

test('drops from the 400 ms default to what the worst device needs', () => {
  const lc = new LatencyController();
  let t = 0;
  let last = lc.current;
  for (let i = 0; i < 300; i++) {
    const r = lc.update([25, 48, 31], (t += 1000));
    if (r !== null) {
      if (i > 20) assert.ok(last - r <= 15, 'after the first jump, decreases are small steps');
      last = r;
    }
  }
  assert.equal(lc.current, 90); // ceil10(48 + 35)
});

test('increases at once when a device needs more', () => {
  const lc = new LatencyController({ initialMs: 100 });
  assert.equal(lc.update([150], 1000), 200); // ceil10(185) + 10 headroom
});

test('respects the floor and ignores devices without data', () => {
  const lc = new LatencyController({ initialMs: 100 });
  for (let t = 0; t < 120000; t += 1000) lc.update([5, null, NaN], t);
  assert.equal(lc.current, 60);
  assert.equal(new LatencyController().update([], 0), null);
});

test('no see-saw: a device hovering near the target causes no changes', () => {
  const lc = new LatencyController({ initialMs: 100 });
  let changes = 0;
  for (let t = 0; t < 120000; t += 1000) if (lc.update([50 + (t % 3000 ? 5 : 0)], t) !== null) changes++;
  assert.ok(changes <= 1, `changes ${changes}`);
});

test('transit tracker percentile', () => {
  const tt = new TransitTracker(100);
  assert.equal(tt.percentile(), null);
  for (let i = 1; i <= 100; i++) tt.add(i);
  assert.equal(tt.percentile(0.98), 99);
  for (let i = 0; i < 100; i++) tt.add(10);
  assert.equal(tt.percentile(0.98), 10);
});

test('first convergence is one jump after the quiet period', () => {
  const lc = new LatencyController();
  let r = null;
  let t = 0;
  for (let i = 0; i < 12 && r === null; i++) r = lc.update([40], (t += 1000));
  assert.equal(r, 80);
  assert.ok(t <= 10000);
});
