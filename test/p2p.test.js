import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packBundle, unpackBundle, parseRoom, roomHash, newRoom, b64url, unb64url } from '../web/p2p/signal.js';
import { encodeFrame, parseFrame, FrameType, OPUS_TIER } from '../web/shared/protocol.js';

test('room links round-trip and reject incomplete links', () => {
  const r = newRoom();
  assert.deepEqual(parseRoom(`https://x.github.io/wave/p2p/join.html${roomHash(r)}`), r);
  assert.equal(parseRoom('https://x/join.html'), null);
  assert.equal(parseRoom('#r=abc.def'), null);
});

test('base64url round-trip', () => {
  const b = Uint8Array.from({ length: 300 }, (_, i) => (i * 37) & 255);
  assert.deepEqual(unb64url(b64url(b)), b);
});

test('audio bundles carry the new frame and the previous one', () => {
  const mk = (seq) => encodeFrame({ type: FrameType.OPUS, tier: OPUS_TIER, seq, captureTimeMs: seq * 20, channels: 2, sampleRate: 48000, payload: new Uint8Array(200 + seq) });
  const bundle = packBundle([mk(11), mk(10)]);
  const frames = unpackBundle(bundle.buffer).map(parseFrame);
  assert.deepEqual(frames.map((f) => f.seq), [11, 10]);
  assert.equal(frames[0].payload.byteLength, 211);
});

test('truncated bundles never read past the end', () => {
  const b = packBundle([new Uint8Array(50), new Uint8Array(60)]);
  assert.equal(unpackBundle(b.subarray(0, 70)).length, 1);
  assert.equal(unpackBundle(new Uint8Array([5])).length, 0);
});
