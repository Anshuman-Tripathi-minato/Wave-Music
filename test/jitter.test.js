import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JitterBuffer } from '../web/shared/jitter.js';

const D = 20;
const fr = (seq, tier = 0) => ({ seq, tier, playAtMs: 1000 + seq * D, durationMs: D });

test('reorders out-of-order frames', () => {
  const jb = new JitterBuffer();
  for (const s of [0, 2, 1, 4, 3]) jb.insert(fr(s), 0);
  const out = jb.pop(0, 5000);
  assert.deepEqual(out.map((f) => f.seq), [0, 1, 2, 3, 4]);
});

test('only pops frames inside the horizon', () => {
  const jb = new JitterBuffer();
  for (let s = 0; s < 10; s++) jb.insert(fr(s), 0);
  const out = jb.pop(1000, 1000 + 3 * D);
  assert.deepEqual(out.map((f) => f.seq), [0, 1, 2]);
  assert.equal(jb.size, 7);
});

test('missing frames become gap markers once a later frame is due', () => {
  const jb = new JitterBuffer();
  for (const s of [0, 1, 4, 5]) jb.insert(fr(s), 0);
  const out = jb.pop(0, 5000);
  assert.deepEqual(out.map((f) => (f.gap ? `g${f.seq}` : f.seq)), [0, 1, 'g2', 'g3', 4, 5]);
  assert.equal(out[2].playAtMs, 1000 + 2 * D);
  assert.equal(jb.stats.gaps, 2);
});

test('a gap waits while its replacement could still arrive', () => {
  const jb = new JitterBuffer();
  jb.insert(fr(0), 0);
  jb.insert(fr(2), 0);
  let out = jb.pop(1000, 1000 + D); // horizon only covers frame 0
  assert.deepEqual(out.map((f) => f.seq), [0]);
  jb.insert(fr(1), 1000); // late-ish but still before its slot
  out = jb.pop(1000, 5000);
  assert.deepEqual(out.map((f) => f.seq), [1, 2]);
});

test('drops frames that are already too late', () => {
  const jb = new JitterBuffer();
  assert.equal(jb.insert(fr(0), 2000), 'late');
  jb.insert(fr(100), 2000);
  jb.insert(fr(50), 2000); // playAt 2000, ends at 2020 > now: accepted
  const out = jb.pop(2015, 9000); // 50 is more than half over by now -> dropped at pop
  assert.ok(!out.some((f) => f.seq === 50));
  assert.ok(jb.stats.late >= 2);
});

test('duplicates are ignored; same seq on another tier is kept for crossfade', () => {
  const jb = new JitterBuffer();
  jb.insert(fr(0, 0), 0);
  assert.equal(jb.insert(fr(0, 0), 0), 'dup');
  jb.insert(fr(1, 0), 0);
  jb.insert(fr(1, 2), 0); // tier switch at seq 1
  const out = jb.pop(0, 5000);
  assert.equal(out[1].tier, 2);
  assert.equal(out[1].xfadeFrom.tier, 0);
});

test('stream restart (seq jumps backwards) resets the buffer', () => {
  const jb = new JitterBuffer();
  for (let s = 5000; s < 5010; s++) jb.insert(fr(s), 0);
  jb.pop(0, 1000 + 5005 * D);
  assert.equal(jb.insert({ seq: 0, tier: 0, playAtMs: 2e6, durationMs: D }, 0), 'reset');
  const out = jb.pop(0, 3e6);
  assert.deepEqual(out.map((f) => f.seq), [0]);
});

test('overflow drops the oldest frames', () => {
  const jb = new JitterBuffer({ maxFrames: 5 });
  for (let s = 0; s < 8; s++) jb.insert(fr(s), 0);
  assert.equal(jb.size, 5);
  assert.equal(jb.stats.overflow, 3);
  assert.deepEqual(jb.pop(0, 1e9).map((f) => f.seq), [3, 4, 5, 6, 7]);
});

test('bufferedMs reports audio ahead of now', () => {
  const jb = new JitterBuffer();
  for (let s = 0; s < 20; s++) jb.insert(fr(s), 0);
  assert.equal(jb.bufferedMs(1000), 400);
});

test('a long hole (host paused) is a discontinuity, not thousands of gaps', () => {
  const jb = new JitterBuffer();
  jb.insert(fr(0), 0);
  jb.insert(fr(30000), 0);
  const out = jb.pop(0, 1e9);
  assert.deepEqual(out.map((f) => f.seq), [0, 30000]);
  assert.equal(jb.stats.gaps, 0);
  assert.equal(jb.stats.discontinuities, 1);
});
