// Integration tests against a real server process.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer, sleep, freePort } from '../loadtest/lib/server-proc.js';
import { VirtualHost } from '../loadtest/lib/virtual-host.js';
import { parseFrame } from '../web/shared/protocol.js';

let server;
before(async () => { server = await startServer({ port: freePort(), maxClients: 3, extraArgs: ['--pin', '2468'] }); });
after(async () => { await server.stop(); });

function connect(hello) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(server.wsUrl, { perMessageDeflate: false });
    const msgs = [];
    const frames = [];
    ws.on('message', (d, bin) => (bin ? frames.push(parseFrame(d)) : msgs.push(JSON.parse(d.toString()))));
    ws.on('open', () => { ws.send(JSON.stringify(hello)); resolve({ ws, msgs, frames, closed: new Promise((r) => ws.on('close', (code) => r(code))) }); });
    ws.on('error', reject);
  });
}
const client = (deviceId, extra = {}) => connect({ type: 'hello', role: 'client', name: deviceId, deviceId, pin: '2468', ...extra });
const waitFor = async (fn, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await sleep(20); } };

test('wrong PIN is rejected with 4004', async () => {
  const c = await connect({ type: 'hello', role: 'client', name: 'x', deviceId: 'badpin00001', pin: '0000' });
  assert.equal(await c.closed, 4004);
});

test('admission control: 4th client gets room_full (4001)', async () => {
  const cs = await Promise.all(['dev-aaaa-1', 'dev-aaaa-2', 'dev-aaaa-3'].map((id) => client(id)));
  await waitFor(() => cs.every((c) => c.msgs.some((m) => m.type === 'welcome')));
  const extra = await client('dev-aaaa-4');
  assert.equal(await extra.closed, 4001);
  assert.ok(extra.msgs.some((m) => m.type === 'room_full'));
  for (const c of cs) c.ws.close();
  await sleep(200);
});

test('host fans out each tier; settings persist across reconnect; kick works', async () => {
  const host = new VirtualHost(server.wsUrl);
  await host.start();
  const hostMsgs = [];
  host.ws.on('message', (d, bin) => { if (!bin) hostMsgs.push(JSON.parse(d.toString())); });
  const a = await client('persist-dev-1');
  const b = await client('persist-dev-2');
  await waitFor(() => a.frames.length > 5 && b.frames.length > 5);
  assert.equal(a.frames.at(-1).tier, 0);

  host.ws.send(JSON.stringify({ type: 'set_tier', deviceId: 'persist-dev-2', tier: 'C' }));
  await waitFor(() => b.frames.some((f) => f.tier === 2));
  const c = b.frames.find((f) => f.tier === 2);
  assert.equal(c.sampleRate, 24000);
  assert.equal(c.channels, 1);
  assert.equal(c.samplesPerChannel, 480);
  // crossfade pair: the switch frame arrives in both tiers with the same seq
  assert.ok(b.frames.some((f) => f.tier === 0 && f.seq === c.seq), 'old-tier copy of the switch frame');
  assert.equal(a.frames.at(-1).tier, 0, 'other client unaffected');

  host.ws.send(JSON.stringify({ type: 'set_volume', deviceId: 'persist-dev-1', volume: 0.42 }));
  host.ws.send(JSON.stringify({ type: 'set_delay', deviceId: 'persist-dev-1', delayMs: 120 }));
  await waitFor(() => a.msgs.some((m) => m.type === 'set_delay'));
  a.ws.close();
  await sleep(150);
  const a2 = await client('persist-dev-1');
  await waitFor(() => a2.msgs.some((m) => m.type === 'welcome'));
  const w = a2.msgs.find((m) => m.type === 'welcome');
  assert.equal(w.volume, 0.42);
  assert.equal(w.delayMs, 120);

  // client cannot send audio or host commands
  a2.ws.send(Buffer.alloc(100));
  a2.ws.send(JSON.stringify({ type: 'kick', deviceId: 'persist-dev-2' }));
  await sleep(200);
  assert.equal(b.ws.readyState, WebSocket.OPEN);

  host.ws.send(JSON.stringify({ type: 'kick', deviceId: 'persist-dev-2' }));
  assert.equal(await b.closed, 4003);
  await waitFor(() => hostMsgs.some((m) => m.type === 'device_list' && m.available.some((d) => d.deviceId === 'persist-dev-2')));

  a2.ws.close();
  host.stop();
});
