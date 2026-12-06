#!/usr/bin/env node
// Wave Music load test.
//
//   npm run loadtest -- --clients 10 [--duration 30] [--latency 5] [--jitter 10] [--fixed]
//                       [--loss 0.2] [--target-latency 400] [--tier auto|A|B|C]
//                       [--url http://127.0.0.1:3000]   (use a running server
//                       instead of spawning one; CPU is then that server's)
//
// Spawns the server (separate process, so its CPU is measured alone), a
// virtual host streaming a tone, and N virtual clients over simulated links.
// Reports per-client drops and buffer health, inter-client skew, server CPU,
// memory and outgoing Mbps, and checks the pass criteria.

import { startServer, serverStats, sleep, freePort } from './lib/server-proc.js';
import { VirtualHost } from './lib/virtual-host.js';
import { VirtualClient } from './lib/virtual-client.js';
import { computeSkew, summarize, table, f0, f1, f2, parseCli } from './lib/report.js';

const opt = parseCli(process.argv.slice(2), {
  clients: 10, duration: 30, warmup: 15, fixed: false, latency: 5, jitter: 10, loss: 0, targetLatency: 400, tier: 'auto', url: '', verbose: false, json: false,
});

const PASS = { skewMs: 30, dropPct: 0.5, cpuPct: 30 };

async function main() {
  const n = opt.clients;
  console.log(`\nWave Music load test: ${n} clients, ${opt.duration}s, link ${opt.latency}ms +/- ${opt.jitter}ms jitter, ${opt.loss}% loss, target latency ${opt.targetLatency}ms\n`);
  let server;
  if (opt.url) {
    const base = String(opt.url).replace(/\/$/, '');
    server = { base, wsUrl: base.replace(/^http/, 'ws') + '/ws', stop: async () => {} };
  } else {
    server = await startServer({ port: freePort(), maxClients: Math.max(20, n + 5), latencyMs: opt.targetLatency, verbose: opt.verbose, extraArgs: opt.fixed ? ['--fixed-latency'] : [] });
  }

  const host = new VirtualHost(server.wsUrl);
  await host.start();
  if (opt.tier !== 'auto') host.ws.send(JSON.stringify({ type: 'set_global_tier', tier: opt.tier }));

  const clients = [];
  for (let i = 0; i < n; i++) {
    const c = new VirtualClient({ wsUrl: server.wsUrl, name: `vc${String(i + 1).padStart(2, '0')}`, latencyMs: opt.latency, jitterMs: opt.jitter, lossPct: opt.loss });
    clients.push(c);
    await c.start();
    await sleep(50);
  }
  const full = clients.filter((c) => c.roomFull).length;
  if (full) console.log(`  ${full} clients were refused: room full`);

  process.stdout.write(`  warming up ${opt.warmup}s`);
  await sleep(opt.warmup * 1000);
  const skewLog = new Map();
  const marks = new Map(clients.map((c) => [c, c.mark()]));
  for (const c of clients) c.skewLog = skewLog;

  const cpu = [];
  const mbps = [];
  const rss = [];
  const lat = [];
  const t0 = Date.now();
  process.stdout.write('\n  measuring');
  while (Date.now() - t0 < opt.duration * 1000) {
    await sleep(1000);
    process.stdout.write('.');
    try {
      const s = await serverStats(server.base);
      cpu.push(s.cpuPercent);
      mbps.push(s.totalMbps);
      rss.push(s.rssMB);
      lat.push(s.targetLatencyMs);
    } catch { /* remote server without /api/stats access */ }
    // Keep the skew log bounded.
    if (skewLog.size > 20000) for (const k of [...skewLog.keys()].slice(0, 5000)) skewLog.delete(k);
  }
  console.log('\n');

  const active = clients.filter((c) => !c.closed && !c.roomFull);
  const rows = active.map((c) => {
    const m = marks.get(c);
    const s = c.summary();
    const exp = Math.max(1, s.expected - m.expected);
    return { ...s, dropped: s.dropped - m.dropped, dropPct: ((s.dropped - m.dropped) / exp) * 100 };
  });
  console.log(table(rows, [
    { key: 'name', label: 'client' },
    { key: 'tier', label: 'tier' },
    { key: 'tierChanges', label: 'tier chg' },
    { key: 'frames', label: 'frames' },
    { key: 'dropped', label: 'dropped' },
    { key: 'dropPct', label: 'drop %', fmt: f2 },
    { key: 'bufferAvg', label: 'buf avg ms', fmt: f0 },
    { key: 'bufferMin', label: 'buf min ms', fmt: f0 },
    { key: 'rttMs', label: 'rtt ms', fmt: f1 },
  ]));

  const skew = computeSkew(skewLog, active.map((c) => c.name));
  const totalDropped = rows.reduce((a, r) => a + r.dropped, 0);
  const totalExpected = active.reduce((a, c) => a + Math.max(0, c.expectedFrames() - marks.get(c).expected), 0);
  const dropPct = (totalDropped / Math.max(1, totalExpected)) * 100;
  const cpuS = summarize(cpu);
  const mbpsS = summarize(mbps);
  const rssS = summarize(rss);

  console.log(`
  inter-client skew  p50 ${f1(skew.p50)} ms   p95 ${f1(skew.p95)} ms   p99 ${f1(skew.p99)} ms   max ${f1(skew.max)} ms   (${skew.samples} frames compared)
  frames dropped     ${totalDropped} / ${totalExpected}  (${f2(dropPct)} %)
  server CPU         avg ${f1(cpuS.avg)} %   max ${f1(cpuS.max)} %   (one core = 100 %)
  server memory      avg ${f0(rssS.avg)} MB  max ${f0(rssS.max)} MB
  outgoing           avg ${f1(mbpsS.avg)} Mbps   max ${f1(mbpsS.max)} Mbps
  target latency     ${lat.length ? `${Math.min(...lat)}-${Math.max(...lat)} ms during measurement` : '-'} (${opt.fixed ? 'fixed' : 'auto'})
  host frames sent   ${host.sent}
`);

  const checks = [
    ['skew p99 < 30 ms', skew.p99 < PASS.skewMs],
    ['drops < 0.5 %', dropPct < PASS.dropPct],
    ['server CPU avg < 30 %', !cpu.length || cpuS.avg < PASS.cpuPct],
  ];
  for (const [label, ok] of checks) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  const allOk = checks.every(([, ok]) => ok);
  console.log(`\n  RESULT: ${allOk ? 'PASS' : 'FAIL'}\n`);
  if (opt.json) {
    console.log(JSON.stringify({ clients: n, skew, dropPct, cpu: cpuS, mbps: mbpsS, rss: rssS, pass: allOk }));
  }

  for (const c of clients) c.leave();
  host.stop();
  await server.stop();
  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
