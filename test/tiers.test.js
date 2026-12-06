import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TierSelector } from '../web/shared/tiers.js';

const good = { dropRate: 0, underruns: 0, bufferMs: 380, targetMs: 400, rttMs: 10 };
const bad = { dropRate: 0.05, underruns: 0, bufferMs: 300, targetMs: 400, rttMs: 30 };
const severe = { dropRate: 0.5, underruns: 3, bufferMs: 50, targetMs: 400, rttMs: 30 };
const meh = { dropRate: 0.01, underruns: 0, bufferMs: 250, targetMs: 400, rttMs: 150 };

test('classify', () => {
  assert.equal(TierSelector.classify(good), 'good');
  assert.equal(TierSelector.classify(bad), 'bad');
  assert.equal(TierSelector.classify(severe), 'severe');
  assert.equal(TierSelector.classify(meh), 'ok');
});

test('one bad report does not downgrade; two do', () => {
  const ts = new TierSelector();
  assert.equal(ts.update(bad, 10000), null);
  assert.equal(ts.update(bad, 11000), 1);
});

test('severe report downgrades immediately but respects min dwell', () => {
  const ts = new TierSelector();
  assert.equal(ts.update(severe, 10000), 1);
  assert.equal(ts.update(severe, 11000), null, 'dwell');
  assert.equal(ts.update(severe, 15000), 2);
  assert.equal(ts.update(severe, 25000), null, 'already lowest');
});

test('upgrade needs 15 s of continuous good reports', () => {
  const ts = new TierSelector({ initialTier: 2 });
  let t = 0;
  let changed = null;
  for (; t <= 14000; t += 1000) changed = ts.update(good, t) ?? changed;
  assert.equal(changed, null);
  for (; t <= 17000 && changed === null; t += 1000) changed = ts.update(good, t);
  assert.equal(changed, 1);
  // an 'ok' report breaks the streak
  for (let i = 0; i < 10; i++) ts.update(good, (t += 1000));
  ts.update(meh, (t += 1000));
  for (let i = 0; i < 10; i++) assert.equal(ts.update(good, (t += 1000)), null);
});

test('flapping link: upgrade wait doubles after a quick re-downgrade (hysteresis)', () => {
  const ts = new TierSelector({ initialTier: 1 });
  let t = 0;
  // stable good -> upgrade to A
  let up = null;
  while (up === null) up = ts.update(good, (t += 1000));
  assert.equal(up, 0);
  // link goes bad right away -> downgrade, penalty applied
  ts.update(bad, (t += 1000));
  assert.ok(ts.update(bad, (t += 4000)) === 1);
  assert.equal(ts.upgradeAfterMs, 30000);
  // simulate a link that alternates every 20 s: count changes over 10 minutes
  let changes = 0;
  for (let i = 0; i < 600; i++) {
    const r = Math.floor(i / 20) % 2 === 0 ? good : bad;
    if (ts.update(r, (t += 1000)) !== null) changes++;
  }
  assert.ok(changes <= 6, `too many tier changes: ${changes}`);
});

test('capacity veto blocks upgrades', () => {
  const ts = new TierSelector({ initialTier: 2 });
  let t = 0;
  for (let i = 0; i < 60; i++) assert.equal(ts.update(good, (t += 1000), () => false), null);
});

test('forceDowngrade steps one tier and honours dwell', () => {
  const ts = new TierSelector();
  assert.equal(ts.forceDowngrade(10000), 1);
  assert.equal(ts.forceDowngrade(11000), null);
  assert.equal(ts.forceDowngrade(20000), 2);
  assert.equal(ts.forceDowngrade(40000), null);
});
