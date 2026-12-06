#!/usr/bin/env node
// Wave Music chaos test.
//
//   npm run chaos -- [--stable 8] [--duration 40]
//
// While a host streams to `stable` well-behaved clients:
//   - 5 extra clients join and leave over and over,
//   - one client reads at only 200 kbps (throttled),
//   - one client stops reading its socket entirely (frozen),
// and we check that the stable clients are unaffected: no extra drops, skew
// still tight, and the bad clients are contained (queue drops / downgraded /
// disconnected by heartbeat) instead of slowing the broadcast.

import { startServer, serverStats, sleep, freePort } from './lib/server-proc.js';
import { VirtualHost } from './lib/virtual-host.js';
import { VirtualClient } from './lib/virtual-client.js';
import { computeSkew, table, f1, f2, f0, parseCli } from './lib/report.js';

const opt = parseCli(process.argv.slice(2), { stable: 8, duration: 40, churn: 5, verbose: false });

async function main() {
  console.log(`\nWave Music chaos test: ${opt.stable} stable clients + ${opt.churn} churning + 1 throttled (200 kbps) + 1 frozen, ${opt.duration}s\n`);
  const server = await startServer({ port: freePort(), maxClients: 40, verbose: opt.verbose });
  const host = new VirtualHost(server.wsUrl);
  await host.start();

  const stable = [];
  for (let i = 0; i < opt.stable; i++) {
    const c = new VirtualClient({ wsUrl: server.wsUrl, name: `stable${i + 1}`, latencyMs: 4, jitterMs: 8 });
    await c.start();
    stable.push(c);
  }
  await sleep(4000);

  const throttled = new VirtualClient({ wsUrl: server.wsUrl, name: 'throttled', latencyMs: 4, jitterMs: 8, throttleKbps: 200 });
  const frozen = new VirtualClient({ wsUrl: server.wsUrl, name: 'frozen', latencyMs: 4, jitterMs: 8, freeze: true });
  await throttled.start();
  await frozen.start();

  const skewLog = new Map();
  const marks = new Map(stable.map((c) => [c, c.mark()]));
  for (const c of stable) c.skewLog = skewLog;

  // Churn: 5 clients join and leave repeatedly.
  let churnJoins = 0;
  let churning = true;
  const churnLoop = async (k) => {
    while (churning) {
      const c = new VirtualClient({ wsUrl: server.wsUrl, name: `churn${k}-${churnJoins}`, latencyMs: 4, jitterMs: 8 });
      churnJoins++;
      await c.start();
      await sleep(1500 + Math.random() * 2500);
      c.leave();
      await sleep(300 + Math.random() * 1000);
    }
  };
  const churners = Array.from({ length: opt.churn }, (_, k) => churnLoop(k));

  const t0 = Date.now();
  const cpu = [];
  let throttledTier = null;
  let frozenGone = false;
  process.stdout.write('  running');
  while (Date.now() - t0 < opt.duration * 1000) {
    await sleep(1000);
    process.stdout.write('.');
    const s = await serverStats(server.base);
    cpu.push(s.cpuPercent);
    const td = s.devices.find((d) => d.name === 'throttled');
    if (td) throttledTier = td.tier;
    frozenGone = !s.devices.find((d) => d.name === 'frozen');
  }
  console.log('\n');
  churning = false;
  await Promise.all(churners);
  const final = await serverStats(server.base);
  const fz = final.devices.find((d) => d.name === 'frozen');
  const th = final.devices.find((d) => d.name === 'throttled');

  const rows = stable.map((c) => {
    const m = marks.get(c);
    const s = c.summary();
    const exp = Math.max(1, s.expected - m.expected);
    return { ...s, dropped: s.dropped - m.dropped, dropPct: ((s.dropped - m.dropped) / exp) * 100 };
  });
  console.log(table(rows, [
    { key: 'name', label: 'stable client' },
    { key: 'tier', label: 'tier' },
    { key: 'frames', label: 'frames' },
    { key: 'dropped', label: 'dropped' },
    { key: 'dropPct', label: 'drop %', fmt: f2 },
    { key: 'bufferMin', label: 'buf min ms', fmt: f0 },
  ]));
  const skew = computeSkew(skewLog, stable.map((c) => c.name));
  const worstDrop = Math.max(...rows.map((r) => r.dropPct));
  const avgCpu = cpu.reduce((a, b) => a + b, 0) / cpu.length;
  console.log(`
  churn joins/leaves      ${churnJoins}
  throttled client        tier ${th ? th.tier : throttledTier ?? '-'}, server queue drops ${th ? th.serverDrops : '-'} (${th ? 'still connected' : 'disconnected'})
  frozen client           ${fz ? `still listed, server queue drops ${fz.serverDrops}, tier ${fz.tier}` : 'disconnected by heartbeat'}${frozenGone ? '' : ''}
  stable skew             p50 ${f1(skew.p50)} ms  p99 ${f1(skew.p99)} ms  max ${f1(skew.max)} ms
  stable worst drop rate  ${f2(worstDrop)} %
  server CPU avg          ${f1(avgCpu)} %
`);
  const checks = [
    ['stable clients: drops < 0.5 % each', worstDrop < 0.5],
    ['stable clients: skew p99 < 30 ms', skew.p99 < 30],
    ['throttled client contained (downgraded or dropping, not blocking)', !th || th.tier !== 'A' || th.serverDrops > 0],
    ['frozen client contained (dropped by heartbeat or queue-capped)', !fz || fz.serverDrops > 0],
  ];
  for (const [label, ok] of checks) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  const ok = checks.every(([, v]) => v);
  console.log(`\n  RESULT: ${ok ? 'PASS' : 'FAIL'}\n`);

  for (const c of [...stable, throttled, frozen]) c.leave();
  host.stop();
  await server.stop();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
