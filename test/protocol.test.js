import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeFrame, parseFrame, pcmView, FrameError, HEADER_BYTES, FrameType, parseControl, cleanString,
  tierWireKbps, tierFromName, clampNum,
} from '../web/shared/protocol.js';

function makeFrame(over = {}) {
  const pcm = new Int16Array(960 * 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 37) % 30000 - 15000;
  return encodeFrame({ tier: 0, seq: 42, captureTimeMs: 1.7e12 + 0.25, channels: 2, sampleRate: 48000, payload: pcm, ...over });
}

test('round trip keeps every header field and the payload', () => {
  const buf = makeFrame();
  assert.equal(buf.byteLength, HEADER_BYTES + 960 * 4);
  const f = parseFrame(buf);
  assert.equal(f.type, FrameType.PCM16);
  assert.equal(f.tier, 0);
  assert.equal(f.seq, 42);
  assert.equal(f.captureTimeMs, 1.7e12 + 0.25);
  assert.equal(f.channels, 2);
  assert.equal(f.sampleRate, 48000);
  assert.equal(f.samplesPerChannel, 960);
  const pcm = pcmView(f.payload);
  assert.equal(pcm[1], 37 - 15000);
});

test('parses from ArrayBuffer and from an odd-offset Node Buffer', () => {
  const buf = makeFrame();
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  assert.equal(parseFrame(ab).seq, 42);
  const big = Buffer.alloc(buf.byteLength + 1);
  Buffer.from(buf).copy(big, 1);
  const odd = big.subarray(1);
  const f = parseFrame(odd);
  const pcm = pcmView(f.payload); // must copy to align
  assert.equal(pcm.length, 1920);
  assert.equal(pcm[1], 37 - 15000);
});

test('rejects malformed frames', () => {
  const good = makeFrame();
  const bad = [
    new Uint8Array(0),
    new Uint8Array(19),
    good.subarray(0, HEADER_BYTES), // no payload
    good.subarray(0, HEADER_BYTES + 3), // not a multiple of 4 bytes
  ];
  const mutate = (off, fn) => { const c = new Uint8Array(good); fn(new DataView(c.buffer), off); return c; };
  bad.push(mutate(0, (dv) => dv.setUint8(0, 9))); // unknown type
  bad.push(mutate(1, (dv) => dv.setUint8(1, 7))); // tier
  bad.push(mutate(6, (dv) => dv.setFloat64(6, NaN, true)));
  bad.push(mutate(6, (dv) => dv.setFloat64(6, -5, true)));
  bad.push(mutate(14, (dv) => dv.setUint16(14, 0, true)));
  bad.push(mutate(14, (dv) => dv.setUint16(14, 6, true)));
  bad.push(mutate(16, (dv) => dv.setUint32(16, 12345, true)));
  for (const b of bad) assert.throws(() => parseFrame(b), FrameError);
  assert.throws(() => parseFrame('hello'), FrameError);
  assert.throws(() => parseFrame(null), FrameError);
  const tooLong = encodeFrame({ tier: 0, seq: 1, captureTimeMs: 1, channels: 1, sampleRate: 48000, payload: new Int16Array(4801) });
  assert.throws(() => parseFrame(tooLong), FrameError);
});

test('fuzz: random bytes and random mutations never crash, only FrameError', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const good = makeFrame();
  let parsed = 0;
  for (let i = 0; i < 20000; i++) {
    let b;
    if (i % 2) {
      b = new Uint8Array(Math.floor(rnd() * 200));
      for (let j = 0; j < b.length; j++) b[j] = rnd() * 256;
    } else {
      b = new Uint8Array(good.subarray(0, Math.floor(rnd() * good.length)));
      for (let k = 0; k < 3; k++) if (b.length) b[Math.floor(rnd() * b.length)] = rnd() * 256;
    }
    try {
      const f = parseFrame(b);
      parsed++;
      assert.ok(f.channels === 1 || f.channels === 2);
      assert.ok(Number.isFinite(f.captureTimeMs));
    } catch (err) {
      assert.ok(err instanceof FrameError, `unexpected ${err}`);
    }
  }
  assert.ok(parsed >= 0);
});

test('control messages are validated', () => {
  assert.equal(parseControl('{"type":"clock_ping","t0":1}').type, 'clock_ping');
  assert.equal(parseControl('{"type":"evil"}'), null);
  assert.equal(parseControl('[1,2]'), null);
  assert.equal(parseControl('not json'), null);
  assert.equal(parseControl('x'.repeat(9000)), null);
  assert.equal(cleanString('  <b>Sam\n\'s  phone</b> ', 40), 'bSam \'s phone/b');
  assert.equal(clampNum('abc', 0, 1, 0.5), 0.5);
  assert.equal(clampNum(9, 0, 1, 0.5), 1);
});

test('tier helpers', () => {
  assert.ok(Math.abs(tierWireKbps(0) - 1546) < 10, `A ~1.5 Mbps, got ${tierWireKbps(0)}`);
  assert.ok(tierWireKbps(1) < tierWireKbps(0) / 1.9);
  assert.ok(tierWireKbps(2) < tierWireKbps(1) / 1.9);
  assert.equal(tierFromName('auto'), null);
  assert.equal(tierFromName('b'), 1);
  assert.equal(tierFromName('Z'), undefined);
});
