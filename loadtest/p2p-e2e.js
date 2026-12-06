#!/usr/bin/env node
// End-to-end test of internet (P2P) mode in real headless Chrome:
//
//   npm run e2e:p2p -- [--listeners 2] [--duration 25] [--chrome /usr/bin/google-chrome]
//
// Serves web/ as plain static files (like GitHub Pages: no Wave server), opens
// the host page with the test tone and N listener pages, each in its own
// browser profile. Signaling uses the real public MQTT relays and STUN, so
// this machine needs internet access. Reports per-listener clock error,
// latency, buffer and drops, and checks they all play in sync.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { parseCli } from './lib/report.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const opt = parseCli(process.argv.slice(2), { listeners: 2, duration: 30, warmup: 15, chrome: '', verbose: false, shots: '' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ static server

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
function serveStatic() {
  const srv = http.createServer((req, res) => {
    const p = path.normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    const file = path.join(WEB, p);
    if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

// ------------------------------------------------------------------ minimal CDP client

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url, { perMessageDeflate: false });
    this.id = 0;
    this.pending = new Map();
    this.ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
      } else if (m.method === 'Runtime.consoleAPICalled' && opt.verbose) {
        console.log(`  [${m.sessionId?.slice(0, 4)}]`, m.params.args.map((a) => a.value ?? a.description).join(' '));
      } else if (m.method === 'Runtime.exceptionThrown') {
        console.log('  page error:', m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      }
    });
  }
  open() { return new Promise((r, j) => { this.ws.once('open', r); this.ws.once('error', j); }); }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async page(url) {
    const { browserContextId } = await this.send('Target.createBrowserContext');
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Runtime.enable', {}, sessionId);
    await this.send('Page.enable', {}, sessionId);
    await this.send('Page.navigate', { url }, sessionId);
    const page = {
      sessionId,
      eval: async (expr) => {
        const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      },
    };
    for (let i = 0; i < 100; i++) {
      try { if (await page.eval('!!window.__wave')) return page; } catch { /* loading */ }
      await sleep(100);
    }
    throw new Error(`page did not load: ${url}`);
  }
}

function findChrome() {
  const c = [opt.chrome, process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
  const hit = c.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('Chrome not found: pass --chrome /path/to/chrome');
  return hit;
}

async function launchChrome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-e2e-'));
  const proc = spawn(findChrome(), [
    '--headless=new', `--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    let buf = '';
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) resolve(m[1]);
    });
    proc.on('exit', () => reject(new Error(`chrome exited: ${buf.slice(-500)}`)));
  });
  return { url, stop: () => { proc.kill('SIGKILL'); setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 500); } };
}

// ------------------------------------------------------------------ test

async function main() {
  const srv = await serveStatic();
  const base = `http://localhost:${srv.address().port}`;
  const chrome = await launchChrome();
  const cdp = new Cdp(chrome.url);
  await cdp.open();
  let ok = false;
  try {
    console.log(`\nWave internet-mode E2E: 1 host + ${opt.listeners} listeners, static files from ${base}\n`);
    const host = await cdp.page(`${base}/p2p/host.html`);

    // 1. Opus delay through WebCodecs (the constant the host uses to align PCM paths).
    const delay = await host.eval(`(async () => {
      const { OpusEncoderStream, OpusDecoderStream, OPUS_DELAY_MS } = await import('./opus.js');
      const out = [];
      const dec = new OpusDecoderStream((f) => out.push(f));
      const enc = new OpusEncoderStream((seq, bytes) => dec.decode({ seq, captureTimeMs: seq, payload: bytes }));
      for (let s = 0; s < 20; s++) {
        const pcm = new Int16Array(1920);
        if (s === 10) { pcm[200] = 30000; pcm[201] = 30000; }
        enc.encode(pcm, 1000 + s);
      }
      await enc.enc.flush(); await dec.dec.flush();
      out.sort((a, b) => a.seq - b.seq);
      let best = -1, bestV = 0;
      out.forEach((f, k) => f.f32[0].forEach((v, i) => { if (Math.abs(v) > bestV) { bestV = Math.abs(v); best = (f.seq - 1000) * 960 + i; } }));
      return { measuredMs: (best - (10 * 960 + 100)) / 48, constantMs: OPUS_DELAY_MS, frames: out.length };
    })()`);
    console.log(`  Opus round trip: impulse comes out ${delay.measuredMs.toFixed(2)} ms late (constant ${delay.constantMs} ms, ${delay.frames} frames)`);

    for (let i = 0; i < 100 && !(await host.eval(`document.getElementById('relayDot').className.includes('ok')`)); i++) await sleep(100);
    const link = await host.eval(`document.getElementById('joinUrl').href`);
    const joinPath = link.replace(/^https?:\/\/[^/]+/, base);
    await host.eval(`__wave.setSource('tone'); __wave.start()`);
    console.log('  host: relays connected, test tone started');

    const listeners = [];
    const t0 = Date.now();
    for (let i = 0; i < opt.listeners; i++) {
      const p = await cdp.page(joinPath);
      await p.eval(`document.getElementById('nameInput').value = 'listener ${i + 1}'; __wave.join()`);
      listeners.push(p);
    }
    const firstSound = new Array(opt.listeners).fill(null);
    let marks = null; // drop counters once auto latency has settled
    while (Date.now() - t0 < opt.duration * 1000) {
      if (!marks && Date.now() - t0 > opt.warmup * 1000) {
        marks = [];
        for (const l of listeners) marks.push(await l.eval('(({ droppedFrames, framesReceived }) => ({ droppedFrames, framesReceived }))(__wave.player.snapshot())'));
      }
      await sleep(500);
      for (let i = 0; i < listeners.length; i++) {
        if (firstSound[i] === null && await listeners[i].eval('!!__wave.player?.snapshot().playing')) firstSound[i] = (Date.now() - t0) / 1000;
      }
      if (opt.verbose) {
        const d = [];
        for (const l of listeners) d.push(await l.eval('(() => { const s = __wave.player.snapshot(); const j = __wave.player.jb.stats; return `${s.targetLatencyMs}/${s.transitP98Ms?.toFixed(0)} jl${j.late} g${j.gaps} o${j.overflow} pl${__wave.player.stats.late} rs${s.resyncs} ur${s.underruns}`; })()'));
        console.log(`  t=${((Date.now() - t0) / 1000).toFixed(1)}  ${d.join('  |  ')}`);
      }
    }

    // 2. Collect results. All pages run on this machine, so timeOrigin+now is
    //    a common reference: a listener's estimate of the host clock should match it.
    const rows = [];
    for (let i = 0; i < listeners.length; i++) {
      rows.push(await listeners[i].eval(`(() => {
        const s = __wave.player.snapshot();
        const errs = [];
        for (let k = 0; k < 50; k++) errs.push(__wave.hostClock.serverNow() - (performance.timeOrigin + performance.now()));
        errs.sort((a, b) => a - b);
        return { state: __wave.state, codec: document.getElementById('codecBadge').textContent, clockErrMs: errs[25], ...s };
      })()`));
    }
    if (opt.verbose) console.log('  debug host:', await host.eval(`JSON.stringify({ sent: __wave.framesSent, cap: document.getElementById('captureStats').textContent, peers: [...__wave.peers.values()].map(p => ({ st: p.stats, ld: p.localDrops, buf: p.audio.bufferedAmount, rs: p.audio.readyState })) })`));
    if (opt.verbose) for (const l of listeners) console.log('  debug listener:', await l.eval(`JSON.stringify({ lead: __wave.player.outputLeadMs(), ol: __wave.player.outputLatencyMs(), base: __wave.player.ctx.baseLatency, c: __wave.counters, dec: __wave.decoder && { st: __wave.decoder.dec.state, q: __wave.decoder.dec.decodeQueueSize, e: __wave.decoder.errors, n: __wave.decoder.decoded.size }, clk: __wave.hostClock.clock.count, stats: __wave.player.stats, jb: __wave.player.jb.stats, ctx: __wave.player.ctx.state })`));
    if (opt.shots) {
      // --shots <dir>: save screenshots of the host (desktop) and a listener (phone size).
      fs.mkdirSync(opt.shots, { recursive: true });
      const shot = async (page, file, width, height, mobile) => {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, page.sessionId);
        await sleep(400);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, page.sessionId);
        fs.writeFileSync(path.join(opt.shots, file), Buffer.from(data, 'base64'));
      };
      await listeners[0].eval(`document.getElementById('statsOverlay').classList.add('hidden')`);
      await shot(host, 'p2p-host.png', 1400, 1000, false);
      await shot(listeners[0], 'p2p-join.png', 400, 860, true);
      console.log(`  screenshots saved in ${opt.shots}`);
    }
    const hostView = await host.eval(`[...__wave.peers.values()].map((p) => ({ name: p.name, kind: p.kind, codec: p.codec, transit: p.stats?.transitP98Ms }))`);
    const latency = await host.eval('__wave.latency');

    console.log('');
    rows.forEach((r, i) => {
      console.log(`  listener ${i + 1}: ${r.state}, ${r.codec}, first sound ${firstSound[i] ?? '-'} s, clock error ${r.clockErrMs.toFixed(2)} ms, `
        + `buffer ${r.bufferMs} ms, transit p98 ${r.transitP98Ms?.toFixed(0)} ms, sync err ${r.syncErrorMs} ms, frames ${r.framesReceived}, dropped ${r.droppedFrames}, underruns ${r.underruns}`);
    });
    console.log(`  host sees: ${hostView.map((p) => `${p.name} (${p.kind}, ${p.codec})`).join('; ')}`);
    console.log(`  auto latency now ${latency} ms\n`);

    rows.forEach((r, i) => {
      r.windowDropped = r.droppedFrames - (marks?.[i].droppedFrames ?? 0);
      r.windowFrames = r.framesReceived - (marks?.[i].framesReceived ?? 0);
    });
    const need = Math.max(...rows.map((r) => r.transitP98Ms || 0)) + 35;
    console.log(`  after warm-up: ${rows.map((r, i) => `listener ${i + 1} dropped ${r.windowDropped}/${r.windowFrames}`).join(', ')}`);
    console.log(`  slowest device needs ${need.toFixed(0)} ms (transit incl. its audio output + 35 ms margin)\n`);
    const clockSpread = Math.max(...rows.map((r) => r.clockErrMs)) - Math.min(...rows.map((r) => r.clockErrMs));
    const checks = [
      ['every listener connected and playing', rows.every((r) => r.state === 'connected' && r.playing)],
      ['Opus used', rows.every((r) => r.codec === 'Opus')],
      ['clock error < 2 ms on every listener', rows.every((r) => Math.abs(r.clockErrMs) < 2)],
      [`listeners within 2 ms of each other (${clockSpread.toFixed(2)} ms)`, clockSpread < 2],
      [`auto latency settled near what the slowest device needs (${latency} ms vs ${need.toFixed(0)} ms)`, latency >= need - 15 && latency <= need + 40],
      ['drops after warm-up < 0.5 %', rows.every((r) => r.windowDropped <= r.windowFrames * 0.005)],
      [`Opus delay constant matches (${delay.measuredMs.toFixed(2)} ms)`, Math.abs(delay.measuredMs - delay.constantMs) < 0.5],
    ];
    for (const [label, pass] of checks) console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${label}`);
    ok = checks.every(([, pass]) => pass);
    console.log(`\n  RESULT: ${ok ? 'PASS' : 'FAIL'}\n`);
  } finally {
    chrome.stop();
    srv.close();
  }
  process.exit(ok ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(2); });
