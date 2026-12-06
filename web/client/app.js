// Wave Web Client: join, play in sync, report stats, obey the host.

import { WaveConnection, getDeviceId } from '/shared/connection.js';
import { WavePlayer, createAudioContext, unlockIOSAudio } from '/shared/player.js';
import { tierName, TIERS, LIMITS } from '/shared/protocol.js';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

const deviceId = getDeviceId();
let info = null;
let ctx = null;
let conn = null;
let player = null;
let wakeLock = null;
let silentAudio = null;
let statsTimer = null;
let lastRxBytes = 0;
let lastRxAt = performance.now();
let rxKbps = 0;
let streamState = 'connecting';
let targetLatency = LIMITS.latencyDefault;
let tier = null;
let calibTaps = [];
const debug = new URLSearchParams(location.search).has('debug');

// ------------------------------------------------------------------ init

$('nameInput').value = store.get('wave.name', defaultName());
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') $('hostLink').classList.remove('hidden');

fetch('/api/info').then((r) => r.json()).then((j) => {
  info = j;
  if (j.pinRequired) $('pinField').classList.remove('hidden');
  $('pinInput').value = store.get('wave.pin', '');
}).catch(() => {});

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}

$('joinBtn').addEventListener('click', join);
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
$('leaveBtn').addEventListener('click', () => leave('You left.'));
$('muteBtn').addEventListener('click', () => {
  if (!player) return;
  player.setMuted(!player.muted);
  conn.send({ type: 'set_mute', muted: player.muted });
  renderMute();
});
$('volume').addEventListener('input', () => {
  const v = Number($('volume').value) / 100;
  player?.setVolume(v);
  $('volLabel').textContent = `${Math.round(v * 100)}%`;
  sendVolumeSoon(v);
});
$('statsBtn').addEventListener('click', () => $('statsOverlay').classList.toggle('hidden'));
if (debug) $('statsOverlay').classList.remove('hidden');
$('tapBtn').addEventListener('pointerdown', onCalibrationTap);

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && ctx) {
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch { /* needs a tap */ } }
    requestWakeLock();
    player?.resync();
  }
});

// ------------------------------------------------------------------ join / leave

async function join() {
  const name = $('nameInput').value.trim().slice(0, 40) || defaultName();
  store.set('wave.name', name);
  const pin = $('pinInput').value.trim();
  if (pin) store.set('wave.pin', pin);
  hideError();
  $('joinBtn').disabled = true;
  try {
    // Must happen synchronously inside the tap on iOS/Android.
    silentAudio = unlockIOSAudio();
    ctx = await createAudioContext();
  } catch (err) {
    showError(`Could not start audio: ${err.message || err}`);
    $('joinBtn').disabled = false;
    return;
  }
  ctx.onstatechange = renderStatus;

  conn = new WaveConnection({
    hello: () => ({
      type: 'hello', role: 'client', name: store.get('wave.name', name), deviceId, pin: store.get('wave.pin', ''),
      ua: navigator.userAgent,
      capabilities: {
        secureContext: window.isSecureContext,
        audioWorklet: window.isSecureContext && 'AudioWorkletNode' in window,
        outputTimestamp: typeof ctx.getOutputTimestamp === 'function',
        sampleRate: ctx.sampleRate,
      },
    }),
  });
  player = new WavePlayer({ ctx, conn });
  player.addEventListener('tier', (e) => { tier = e.detail; renderTier(); });
  conn.addEventListener('state', onConnState);
  conn.addEventListener('message', (e) => onMessage(e.detail));
  conn.addEventListener('synced', () => player.tick());
  conn.start();
  player.start();
  requestWakeLock();

  $('joinView').classList.add('hidden');
  $('playView').classList.remove('hidden');
  $('deviceName').textContent = name;
  $('joinBtn').disabled = false;
  statsTimer = setInterval(sendStats, 1000);
  renderStatus();
}

function leave(message, isError = false) {
  clearInterval(statsTimer);
  statsTimer = null;
  player?.stop();
  conn?.stop(true);
  player = null;
  conn = null;
  try { silentAudio?.pause(); } catch { /* ignore */ }
  try { ctx?.close(); } catch { /* ignore */ }
  ctx = null;
  try { wakeLock?.release(); } catch { /* ignore */ }
  wakeLock = null;
  $('playView').classList.add('hidden');
  $('joinView').classList.remove('hidden');
  if (message) showError(message, !isError);
}

// ------------------------------------------------------------------ server messages

function onConnState(e) {
  const { state, fatal, attempt, welcome } = e.detail;
  if (state === 'open' && welcome) {
    $('deviceName').textContent = welcome.name;
    store.set('wave.name', welcome.name);
    player.setVolume(welcome.volume);
    player.setMuted(welcome.muted);
    player.setDelay(welcome.delayMs);
    player.setLatency(welcome.targetLatencyMs);
    targetLatency = welcome.targetLatencyMs;
    streamState = welcome.streamState;
    tier = welcome.tier;
    $('volume').value = Math.round(welcome.volume * 100);
    $('volLabel').textContent = `${Math.round(welcome.volume * 100)}%`;
    renderMute();
    renderTier();
    showCalibration(!!welcome.calibration);
  }
  if (state === 'closed' && fatal) {
    const reason = typeof fatal.reason === 'string' && fatal.reason ? fatal.reason : 'Disconnected';
    const text = {
      4001: `Room is full. ${reason}`,
      4003: 'The host removed this device.',
      4004: 'Wrong room PIN.',
      4005: 'Too many wrong PINs. Wait a minute and try again.',
    }[fatal.code] || reason;
    leave(text, true);
    return;
  }
  if (state === 'reconnecting' && attempt >= 3) diagnoseConnectivity();
  renderStatus();
}

function onMessage(msg) {
  switch (msg.type) {
    case 'set_volume':
      player.setVolume(msg.volume);
      $('volume').value = Math.round(msg.volume * 100);
      $('volLabel').textContent = `${Math.round(msg.volume * 100)}%`;
      break;
    case 'set_mute': player.setMuted(msg.muted); renderMute(); break;
    case 'set_delay': player.setDelay(msg.delayMs); break;
    case 'set_latency': player.setLatency(msg.latencyMs); targetLatency = msg.latencyMs; break;
    case 'set_tier': tier = msg.tier; renderTier(); break;
    case 'stream_state':
      streamState = msg.state;
      if (msg.targetLatencyMs) { targetLatency = msg.targetLatencyMs; player.setLatency(msg.targetLatencyMs); }
      break;
    case 'resync': player.resync(); break;
    case 'rename': $('deviceName').textContent = msg.name; store.set('wave.name', msg.name); break;
    case 'calibration': showCalibration(msg.on); break;
    case 'room_full': case 'kick': case 'error': break; // handled via close code
    default: break;
  }
  renderStatus();
}

// ------------------------------------------------------------------ stats

function sendStats() {
  if (!conn || !player) return;
  const now = performance.now();
  rxKbps = ((conn.rxBytes - lastRxBytes) * 8) / (now - lastRxAt);
  lastRxBytes = conn.rxBytes;
  lastRxAt = now;
  const s = player.snapshot();
  const c = conn.clock;
  conn.send({
    type: 'stats', deviceId, ...s,
    rttMs: round1(c.rtt), offsetMs: round1(c.offset), jitterMs: round1(c.jitter),
    rxKbps: Math.round(rxKbps), tier: tier ?? s.tier, state: streamState,
  });
  renderStatus(s);
  if (!$('statsOverlay').classList.contains('hidden')) {
    $('statsOverlay').textContent = [
      `conn      ${conn.state}${conn.synced ? ' · synced' : ''}`,
      `stream    ${streamState}`,
      `tier      ${tierName(tier ?? -1)} ${TIERS[tier]?.label || ''}`,
      `rtt       ${c.rtt.toFixed(1)} ms  jitter ${c.jitter.toFixed(1)} ms`,
      `offset    ${c.offset.toFixed(1)} ms`,
      `buffer    ${s.bufferMs} ms / target ${targetLatency} ms`,
      `transit   p98 ${s.transitP98Ms ?? '–'} ms`,
      `sync err  ${s.syncErrorMs} ms  rate ${((s.rate - 1) * 1e6).toFixed(0)} ppm`,
      `out lat   ${s.outputLatencyMs} ms  ctx ${ctx?.sampleRate} Hz ${ctx?.state}`,
      `delay     ${player.delayMs} ms`,
      `frames    ${s.framesReceived}  dropped ${s.droppedFrames}`,
      `underruns ${s.underruns}  resyncs ${s.resyncs}`,
      `rx        ${Math.round(rxKbps)} kbps`,
      `secure    ${window.isSecureContext}`,
    ].join('\n');
  }
}

// ------------------------------------------------------------------ rendering

function renderStatus(snap) {
  if (!conn) return;
  const s = snap || player?.snapshot();
  let text = 'Connecting…';
  let cls = 'warn';
  if (ctx && ctx.state !== 'running') {
    text = 'Audio paused — tap to resume';
    cls = 'bad';
    if (!resumeArmed) {
      resumeArmed = true;
      document.body.addEventListener('click', resumeOnce, { once: true });
    }
  } else if (conn.state === 'reconnecting') {
    text = 'Reconnecting…';
  } else if (conn.state === 'open') {
    if (streamState === 'waiting_host') text = 'Waiting for host…';
    else if (streamState === 'paused' || streamState === 'stopped') text = 'Host paused the music';
    else if (streamState === 'server_stopping') { text = 'Host server stopped'; cls = 'bad'; }
    else if (!conn.synced) text = 'Syncing clock…';
    else if (s && s.playing && s.bufferMs > 10) { text = 'In sync'; cls = 'ok'; }
    else text = 'Buffering…';
  }
  $('statusText').textContent = text;
  $('statusDot').className = `dot ${cls}`;
  document.querySelector('.viz').classList.toggle('live', cls === 'ok' && !player?.muted);
  if (s) {
    // At low latency a small buffer is healthy: judge it against an absolute floor.
    const health = Math.min(1, s.bufferMs / Math.max(40, targetLatency * 0.5));
    const bar = $('bufBar');
    bar.firstElementChild.style.width = `${Math.round(health * 100)}%`;
    bar.className = `bar ${health > 0.7 ? 'ok' : health > 0.4 ? 'warn' : 'bad'}`;
    $('bufLabel').textContent = `${s.bufferMs} ms`;
  }
}

let resumeArmed = false;
async function resumeOnce() {
  resumeArmed = false;
  try { await ctx?.resume(); } catch { /* ignore */ }
  player?.resync();
  renderStatus();
}

function renderMute() {
  $('muteBtn').textContent = player?.muted ? 'Unmute' : 'Mute';
  $('muteBtn').classList.toggle('on', !!player?.muted);
}

function renderTier() {
  const b = $('tierBadge');
  const t = TIERS[tier];
  b.textContent = t ? `Tier ${t.name}` : '–';
  b.className = `badge ${t ? 't' + t.name : ''}`;
  b.title = t ? t.label : 'Quality tier';
}

let volTimer = null;
function sendVolumeSoon(v) {
  clearTimeout(volTimer);
  volTimer = setTimeout(() => conn?.send({ type: 'set_volume', volume: v }), 250);
}

// ------------------------------------------------------------------ wake lock & diagnostics

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) {
    $('wakeNote').textContent = window.isSecureContext
      ? 'Keep the screen on while listening: this browser cannot keep it awake automatically.'
      : 'Keep the screen on while listening (auto screen-on needs the HTTPS link from the host, or the Wave Music app).';
    return;
  }
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    $('wakeNote').textContent = 'Screen will stay on while Wave is playing.';
  } catch {
    $('wakeNote').textContent = 'Keep the screen on while listening for the best sync.';
  }
}

let diagnosing = false;
async function diagnoseConnectivity() {
  if (diagnosing) return;
  diagnosing = true;
  const box = $('notices');
  try {
    const r = await fetch('/api/ping', { cache: 'no-store' });
    if (r.ok) {
      setNotice(box, 'warn', 'The host page loads but the live connection keeps failing. A VPN, proxy or firewall may be blocking WebSockets. Turn VPN off and retry.');
    }
  } catch {
    setNotice(box, 'error', 'Cannot reach the host. Check that this device is on the same Wi-Fi. Guest networks and some routers use "client/AP isolation", which blocks devices from talking to each other: use a phone hotspot or a router with isolation off.');
  } finally {
    setTimeout(() => { diagnosing = false; }, 15000);
  }
}

function setNotice(box, level, text) {
  box.innerHTML = '';
  const d = document.createElement('div');
  d.className = `notice ${level}`;
  d.textContent = text;
  box.appendChild(d);
  setTimeout(() => { if (conn?.state === 'open') box.innerHTML = ''; }, 20000);
}

// ------------------------------------------------------------------ calibration

function showCalibration(on) {
  $('calibCard').classList.toggle('hidden', !on);
  calibTaps = [];
  $('calibStatus').textContent = '0 / 8 taps';
}

function onCalibrationTap(e) {
  e.preventDefault();
  if (!conn?.synced || !player) return;
  // Clicks are captured at server times k*1000 ms and should be heard at
  // k*1000 + latency + delay. A tap's distance from that instant is this
  // device's error (plus a human bias that is similar on every device).
  const serverTap = conn.serverNow();
  const shift = player.targetLatencyMs + player.delayMs;
  const k = Math.round((serverTap - shift) / 1000);
  const diff = serverTap - (k * 1000 + shift);
  calibTaps.push(diff);
  $('calibStatus').textContent = `${calibTaps.length} / 8 taps`;
  if (calibTaps.length >= 8) {
    const sorted = calibTaps.slice(-8).sort((a, b) => a - b);
    const med = (sorted[3] + sorted[4]) / 2;
    const newDelay = Math.round(Math.max(LIMITS.delayMin, Math.min(LIMITS.delayMax, player.delayMs - med)));
    player.setDelay(newDelay);
    conn.send({ type: 'set_delay', delayMs: newDelay });
    $('calibStatus').textContent = `Done: delay set to ${newDelay} ms (heard ${med > 0 ? 'late' : 'early'} by ${Math.abs(Math.round(med))} ms). Tap 8 more to refine.`;
    calibTaps = [];
  }
}

// ------------------------------------------------------------------ helpers

function defaultName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows laptop';
  return 'Laptop';
}

function showError(text, info = false) {
  const el = $('joinError');
  el.textContent = text;
  el.className = `notice ${info ? 'info' : 'error'}`;
}
function hideError() { $('joinError').className = 'notice error hidden'; }
function round1(v) { return Math.round(v * 10) / 10; }
