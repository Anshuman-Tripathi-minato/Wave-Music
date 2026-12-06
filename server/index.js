#!/usr/bin/env node
// Wave Music server: static web app + WebSocket room + discovery.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { parseArgs, HELP } from './config.js';
import { createLogger } from './logger.js';
import { DeviceStore } from './store.js';
import { Room } from './room.js';
import { lanAddresses, hotspotHints, isLoopback } from './net.js';

let cfg;
try {
  cfg = parseArgs();
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
if (cfg.help) {
  console.log(HELP);
  process.exit(0);
}

const log = createLogger(cfg);
const store = new DeviceStore(cfg.dataDir, log);
const room = new Room({ cfg, log, store });
const WEB = path.join(cfg.root, 'web');
const pkg = JSON.parse(fs.readFileSync(path.join(cfg.root, 'package.json'), 'utf8'));

// ---------------------------------------------------------------- HTTP app

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const sendPage = (file) => (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(WEB, file));
};

app.get('/', (req, res, next) => {
  // The host laptop itself gets the dashboard; everyone else the player.
  if (isLoopback(req.socket.remoteAddress) && req.query.client === undefined) return res.redirect('/host');
  return sendPage('client/index.html')(req, res, next);
});
app.get('/host', sendPage('host/index.html'));
app.get('/join', sendPage('client/index.html'));
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(WEB, 'sw.js'));
});
app.get('/manifest.webmanifest', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(WEB, 'client', 'manifest.webmanifest'));
});

app.get('/api/info', async (req, res) => {
  const urls = joinUrls();
  let qrSvg = '';
  try {
    qrSvg = await QRCode.toString(urls.primary, { type: 'svg', margin: 1, color: { dark: '#e8ecff', light: '#00000000' } });
  } catch { /* ignore */ }
  res.json({
    name: 'Wave Music', version: pkg.version, urls, qrSvg,
    pinRequired: !!cfg.pin, maxClients: cfg.maxClients, https: cfg.https,
    hotspotHints: hotspotHints(), hostname: os.hostname(),
  });
});

app.get('/api/qr.svg', async (req, res) => {
  const text = String(req.query.text || joinUrls().primary).slice(0, 300);
  try {
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1 });
    res.type('image/svg+xml').send(svg);
  } catch {
    res.status(400).end();
  }
});

// Load-test/diagnostic stats: host laptop only.
app.get('/api/stats', (req, res) => {
  if (!isLoopback(req.socket.remoteAddress)) return res.status(403).end();
  res.json(room.snapshot());
});

// Health probe used by clients to tell "server down" from "WebSocket blocked".
app.get('/api/ping', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, t: Date.now() });
});

app.use(express.static(WEB, {
  index: false,
  setHeaders(res, p) {
    if (p.endsWith('.html') || p.endsWith('.js') || p.endsWith('.css')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

// ---------------------------------------------------------------- WebSocket

const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false, // compression would add CPU per client and cannot share buffers
  maxPayload: 64 * 1024,
  clientTracking: false,
});

function attachUpgrade(server) {
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    wss.handleUpgrade(req, socket, head, (ws) => room.handleConnection(ws, req));
  });
}

// ---------------------------------------------------------------- servers

function joinUrls() {
  const addrs = lanAddresses().filter((a) => !a.virtual && !a.address.startsWith('169.254.'));
  const scheme = cfg.https ? 'https' : 'http';
  const port = cfg.https ? cfg.httpsPort : cfg.port;
  const all = addrs.map((a) => ({ iface: a.iface, url: `${scheme}://${a.address}:${port}/` }));
  if (cfg.https) all.push(...addrs.map((a) => ({ iface: a.iface + ' (http)', url: `http://${a.address}:${cfg.port}/` })));
  return {
    primary: all[0]?.url || `${scheme}://${os.hostname()}.local:${port}/`,
    all,
    host: `http://localhost:${cfg.port}/host`,
  };
}

const httpServer = http.createServer(app);
attachUpgrade(httpServer);
const servers = [httpServer];

async function loadHttpsCert() {
  const certFile = path.join(cfg.dataDir, 'cert.pem');
  const keyFile = path.join(cfg.dataDir, 'key.pem');
  const ips = lanAddresses().map((a) => a.address).sort();
  const metaFile = path.join(cfg.dataDir, 'cert.json');
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (JSON.stringify(meta.ips) === JSON.stringify(ips) && meta.expires > Date.now() + 86400000) {
      return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
    }
  } catch { /* regenerate */ }
  let selfsigned;
  try {
    selfsigned = (await import('selfsigned')).default;
  } catch {
    throw new Error('HTTPS needs the optional "selfsigned" package: run npm install');
  }
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 2, value: `${os.hostname()}.local` },
    { type: 7, ip: '127.0.0.1' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];
  const pems = selfsigned.generate([{ name: 'commonName', value: 'Wave Music' }], {
    days: 365, keySize: 2048, algorithm: 'sha256', extensions: [{ name: 'subjectAltName', altNames }],
  });
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(metaFile, JSON.stringify({ ips, expires: Date.now() + 364 * 86400000 }));
  return { cert: pems.cert, key: pems.private };
}

function listen(server, port, label) {
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') reject(new Error(`Port ${port} is in use. Stop the other program or run: npm start -- --${label === 'https' ? 'https-port' : 'port'} ${port + 1}`));
      else reject(err);
    });
    server.listen(port, cfg.host, resolve);
  });
}

let bonjour = null;
async function advertise() {
  if (!cfg.mdns) return;
  try {
    const { Bonjour } = await import('bonjour-service');
    bonjour = new Bonjour();
    bonjour.publish({
      name: `Wave Music on ${os.hostname()}`.slice(0, 60),
      type: 'wavemusic',
      protocol: 'tcp',
      port: cfg.port,
      txt: { v: '1', path: '/ws', pin: cfg.pin ? '1' : '0', https: cfg.https ? String(cfg.httpsPort) : '0' },
    });
    log.debug('mDNS: advertising _wavemusic._tcp', { port: cfg.port });
  } catch (err) {
    log.warn('mDNS advertising unavailable (apps can still join by QR code or IP)', { err });
  }
}

async function main() {
  await listen(httpServer, cfg.port, 'port');
  if (cfg.https) {
    const tls = await loadHttpsCert();
    const httpsServer = https.createServer(tls, app);
    attachUpgrade(httpsServer);
    await listen(httpsServer, cfg.httpsPort, 'https');
    servers.push(httpsServer);
  }
  await advertise();
  await printBanner();
}

async function printBanner() {
  const urls = joinUrls();
  if (cfg.quiet) return;
  const lines = [
    '',
    '  \x1b[36m~ ~ ~  W A V E   M U S I C  ~ ~ ~\x1b[0m',
    '',
    `  Host dashboard (open on THIS laptop in Chrome/Edge):  \x1b[1m${urls.host}\x1b[0m`,
    `  Join from phones/laptops on the same Wi-Fi:            \x1b[1m${urls.primary}\x1b[0m`,
  ];
  for (const u of urls.all.slice(1)) lines.push(`      also: ${u.url}  (${u.iface})`);
  if (cfg.pin) lines.push(`  Room PIN: \x1b[1m${cfg.pin}\x1b[0m`);
  lines.push(`  Max clients: ${cfg.maxClients}   Target latency: ${cfg.latencyMs} ms`);
  for (const h of hotspotHints()) lines.push(`  \x1b[33m! ${h.text}\x1b[0m`);
  if (!urls.all.length) lines.push('  \x1b[33m! No LAN address found. Connect this laptop to Wi-Fi or start a hotspot.\x1b[0m');
  console.log(lines.join('\n'));
  try {
    const qr = await QRCode.toString(urls.primary, { type: 'terminal', small: true });
    console.log('\n' + qr.split('\n').map((l) => '  ' + l).join('\n'));
  } catch { /* ignore */ }
  console.log('  Scan to join. Press Ctrl+C to stop.\n');
}

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  log.info('shutting down');
  room.shutdown();
  try { bonjour?.unpublishAll(() => bonjour.destroy()); } catch { /* ignore */ }
  for (const s of servers) s.close();
  setTimeout(() => process.exit(0), 600).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => log.error('uncaught exception', { err: err.stack || String(err) }));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', { err: String(err?.stack || err) }));

main().catch((err) => {
  log.error(err.message);
  process.exit(1);
});
