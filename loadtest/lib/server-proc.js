// Start a Wave server child process for a test run, or point at an existing one.

import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function startServer({ port, maxClients = 40, latencyMs = 400, extraArgs = [], verbose = false }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-loadtest-'));
  const args = [path.join(ROOT, 'server', 'index.js'), '--port', String(port), '--no-mdns', '--quiet',
    '--data-dir', dataDir, '--max-clients', String(maxClients), '--latency', String(latencyMs), ...extraArgs];
  const child = spawn(process.execPath, args, { stdio: ['ignore', verbose ? 'inherit' : 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; if (verbose) process.stderr.write(d); });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited: ${stderr}`);
    try {
      const r = await fetch(`${base}/api/ping`);
      if (r.ok) break;
    } catch { /* not yet */ }
    if (Date.now() - t0 > 10000) throw new Error('server did not start in 10 s');
    await sleep(100);
  }
  return {
    base,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    pid: child.pid,
    async stop() {
      child.kill('SIGTERM');
      await sleep(300);
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

export async function serverStats(base) {
  const r = await fetch(`${base}/api/stats`);
  return r.json();
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function freePort() {
  return 39000 + Math.floor(Math.random() * 2000);
}
