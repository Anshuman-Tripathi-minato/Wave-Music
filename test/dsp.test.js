import { test } from 'node:test';
import assert from 'node:assert/strict';
import { downmixToMono, Decimator2 } from '../web/shared/dsp.js';
import { SendQueue } from '../server/sendqueue.js';

test('downmix averages channels', () => {
  const m = downmixToMono(new Int16Array([100, 300, -200, -400]));
  assert.deepEqual([...m], [200, -300]);
});

function sine(freq, rate, n, start) {
  const a = new Int16Array(n);
  for (let i = 0; i < n; i++) a[i] = Math.round(10000 * Math.sin((2 * Math.PI * freq * (start + i)) / rate));
  return a;
}

test('decimator is continuous across frame boundaries (odd and even frame sizes)', () => {
  const dec = new Decimator2();
  const ref = new Decimator2();
  const total = 48000;
  const whole = ref.process(sine(440, 48000, total, 0));
  const parts = [];
  let pos = 0;
  const sizes = [960, 961, 959, 480, 1];
  let k = 0;
  while (pos < total) {
    const n = Math.min(sizes[k++ % sizes.length], total - pos);
    parts.push(...dec.process(sine(440, 48000, n, pos)));
    pos += n;
  }
  assert.equal(parts.length, whole.length);
  for (let i = 0; i < whole.length; i++) assert.ok(Math.abs(parts[i] - whole[i]) <= 1, `mismatch at ${i}`);
});

test('decimator passes 1 kHz and rejects 18 kHz', () => {
  const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
  const pass = new Decimator2().process(sine(1000, 48000, 9600, 0)).subarray(100);
  const stop = new Decimator2().process(sine(18000, 48000, 9600, 0)).subarray(100);
  assert.ok(rms(pass) > 6500, `passband rms ${rms(pass)}`);
  assert.ok(rms(stop) < 400, `stopband rms ${rms(stop)}`);
});

test('send queue drops the oldest and counts drops', () => {
  const q = new SendQueue(3);
  for (let i = 0; i < 5; i++) q.push(i);
  assert.equal(q.dropped, 2);
  assert.deepEqual([q.shift(), q.shift(), q.shift(), q.shift()], [2, 3, 4, undefined]);
});
