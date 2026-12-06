// Wave Host Page: captures tab audio, streams Tier A frames to the server,
// and controls every device.

import { WaveConnection, getDeviceId } from '/shared/connection.js';
import { WavePlayer, createAudioContext } from '/shared/player.js';
import { encodeFrame, FRAME_MS, tierWireKbps, LIMITS } from '/shared/protocol.js';

const $ = (id) => document.getElementById(id);
const debug = new URLSearchParams(location.search).has('debug');

// ------------------------------------------------------------------ host control connection

const hostConn = new WaveConnection({ hello: () => ({ type: 'hello', role: 'host', name: 'Host', ua: navigator.userAgent }) });
let serverState = { devices: [], available: [], stream: {}, capacity: {} };
let maxClients = 20;

hostConn.addEventListener('state', (e) => {
  const { state, fatal, welcome } = e.detail;
  if (state === 'open' && welcome) {
    maxClients = welcome.maxClients;
    $('maxClients').textContent = maxClients;
    $('latency').value = welcome.targetLatencyMs;
    $('latLabel').textContent = `${welcome.targetLatencyMs} ms`;
    $('globalTier').value = welcome.globalTier === '?' ? 'auto' : welcome.globalTier;
    // After a reconnect, tell the server whether we are still live.
    if (capture) hostConn.send({ type: 'stream_state', state: 'live' });
  }
  const ok = state === 'open';
  $('serverDot').className = `dot ${ok ? 'ok' : state === 'closed' ? 'bad' : 'warn'}`;
  $('serverText').textContent = ok ? 'Server connected' : state === 'closed' ? (fatal?.reason || 'Disconnected') : 'Reconnecting…';
});
hostConn.addEventListener('message', (e) => {
  const msg = e.detail;
  if (msg.type === 'device_list') {
    serverState = msg;
    renderDevices();
    renderCapacity();
    renderStream();
  } else if (msg.type === 'error') {
    showCaptureError(msg.message);
  }
});
hostConn.start();

// ------------------------------------------------------------------ capture

let capture = null; // { stream, ctx, node, gain, track }
let seqBase = 0;
let anchor = null;
let lagMin = Infinity;
let lagBaseline = null;
let lagCount = 0;
let framesSent = 0;
let framesDroppedLocal = 0;
let calibration = false;
let clickPos = -1;
let lastPeak = [0, 0];

$('startBtn').addEventListener('click', startCapture);
$('stopBtn').addEventListener('click', () => stopCapture('Stopped.'));

async function startCapture() {
  hideCaptureError();
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return showCaptureError('This browser cannot capture tab audio. Use desktop Chrome or Edge on the host laptop.');
  }
  if (!window.isSecureContext) {
    return showCaptureError(`Open the dashboard as http://localhost:${location.port || 80}/host on the host laptop (capture needs a secure context).`);
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true, // required by Chrome; dropped right away below
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        suppressLocalAudioPlayback: $('suppressLocal').checked,
      },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      preferCurrentTab: false,
    });
  } catch (err) {
    if (err.name === 'NotAllowedError') return showCaptureError('Sharing was cancelled.');
    return showCaptureError(`Could not start capture: ${err.message}`);
  }
  const audio = stream.getAudioTracks()[0];
  // We never use the picture: stop it immediately to save CPU.
  for (const v of stream.getVideoTracks()) v.stop();
  if (!audio) {
    for (const t of stream.getTracks()) t.stop();
    return showCaptureError('No audio was shared. Start again, choose the Chrome TAB that plays music, and tick “Share tab audio” at the bottom of the picker.');
  }
  try {
    const ctx = await createAudioContextForCapture();
    await ctx.audioWorklet.addModule('/host/capture-worklet.js');
    const src = ctx.createMediaStreamSource(new MediaStream([audio]));
    const gain = ctx.createGain();
    gain.gain.value = Number($('globalVolume').value) / 100;
    const node = new AudioWorkletNode(ctx, 'wave-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' });
    const sink = ctx.createGain();
    sink.gain.value = 0; // keeps the graph pulled without making sound
    src.connect(gain).connect(node).connect(sink).connect(ctx.destination);
    node.port.onmessage = (e) => onBlock(e.data);
    audio.addEventListener('ended', () => stopCapture('Sharing ended (the tab was closed or you clicked “Stop sharing”).'));
    capture = { stream, ctx, node, gain, track: audio };
    anchor = null;
    lagBaseline = null;
    hostConn.send({ type: 'stream_state', state: 'live' });
    $('startBtn').disabled = true;
    $('stopBtn').disabled = false;
    const label = audio.label || 'tab audio';
    $('captureHelp').textContent = `Capturing: ${label}`;
    renderStream();
  } catch (err) {
    for (const t of stream.getTracks()) t.stop();
    showCaptureError(`Audio pipeline failed: ${err.message}`);
  }
}

async function createAudioContextForCapture() {
  const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  if (ctx.state !== 'running') await ctx.resume();
  return ctx;
}

function stopCapture(message) {
  if (!capture) return;
  try { capture.node.port.onmessage = null; } catch { /* ignore */ }
  for (const t of capture.stream.getTracks()) t.stop();
  capture.ctx.close().catch(() => {});
  capture = null;
  hostConn.send({ type: 'stream_state', state: 'stopped' });
  $('startBtn').disabled = false;
  $('stopBtn').disabled = true;
  $('meterL').style.width = '0';
  $('meterR').style.width = '0';
  $('captureHelp').textContent = message || 'Stopped.';
  renderStream();
}

/**
 * Timestamp a captured block. Timestamps advance exactly 20 ms per block (the
 * audio clock is the reference), anchored to the server clock when capture
 * starts. A slow slew keeps them aligned with the server clock if the sound
 * card clock drifts: the minimum observed lag over 2 s windows must stay put.
 */
function stamp(index) {
  const now = hostConn.serverNow();
  if (!anchor) {
    anchor = { server: now - FRAME_MS - (capture.ctx.baseLatency || 0) * 1000, index };
    // seq derived from time keeps increasing across restarts and page reloads.
    seqBase = (Math.floor(anchor.server / FRAME_MS) - index) >>> 0;
    lagBaseline = null;
    lagMin = Infinity;
    lagCount = 0;
  }
  const ts = anchor.server + (index - anchor.index) * FRAME_MS;
  const lag = now - ts;
  if (lag > 1500 || lag < -50) {
    // The page was frozen or the clock jumped: start a fresh timeline.
    anchor = null;
    return stamp(index);
  }
  lagMin = Math.min(lagMin, lag);
  if (++lagCount >= 100) {
    if (lagBaseline === null) lagBaseline = lagMin;
    else anchor.server += Math.max(-2, Math.min(2, lagMin - lagBaseline));
    lagMin = Infinity;
    lagCount = 0;
  }
  return ts;
}

function onBlock({ pcm, index, peakL, peakR }) {
  if (!capture) return;
  lastPeak = [Math.max(peakL, lastPeak[0] * 0.85), Math.max(peakR, lastPeak[1] * 0.85)];
  if (!hostConn.synced) return;
  const ts = stamp(index);
  const samples = new Int16Array(pcm);
  if (calibration) writeClicks(samples, ts);
  if (hostConn.bufferedAmount > 512 * 1024) { framesDroppedLocal++; return; }
  const frame = encodeFrame({ tier: 0, seq: (seqBase + index) >>> 0, captureTimeMs: ts, channels: 2, sampleRate: 48000, payload: samples });
  if (hostConn.sendBinary(frame)) framesSent++;
}

/** Calibration: replace the audio with a short click at every whole server second. */
function writeClicks(samples, ts) {
  const n = samples.length / 2;
  const next = Math.ceil(ts / 1000) * 1000;
  const startAt = next < ts + FRAME_MS ? Math.round((next - ts) * 48) : -1;
  for (let i = 0; i < n; i++) {
    if (i === startAt) clickPos = 0;
    let v = 0;
    if (clickPos >= 0 && clickPos < 960) {
      v = Math.sin((2 * Math.PI * 1500 * clickPos) / 48000) * Math.exp(-clickPos / 200) * 0.8;
      clickPos++;
    } else {
      clickPos = -1;
    }
    const s = Math.round(v * 32767);
    samples[2 * i] = s;
    samples[2 * i + 1] = s;
  }
}

// Meter animation
(function meterLoop() {
  if (capture) {
    $('meterL').style.width = `${Math.min(100, lastPeak[0] * 100)}%`;
    $('meterR').style.width = `${Math.min(100, lastPeak[1] * 100)}%`;
    lastPeak = [lastPeak[0] * 0.9, lastPeak[1] * 0.9];
  }
  requestAnimationFrame(meterLoop);
})();

setInterval(() => {
  if (!capture) { $('captureStats').textContent = ''; return; }
  $('captureStats').textContent = `sent ${framesSent} frames · local drops ${framesDroppedLocal} · clock rtt ${hostConn.clock.rtt.toFixed(1)} ms`;
}, 1000);

// ------------------------------------------------------------------ global controls

$('globalVolume').addEventListener('input', () => {
  const v = Number($('globalVolume').value) / 100;
  $('gvolLabel').textContent = `${Math.round(v * 100)}%`;
  if (capture) capture.gain.gain.setTargetAtTime(v, capture.ctx.currentTime, 0.03);
});
$('latency').addEventListener('input', () => { $('latLabel').textContent = `${$('latency').value} ms`; });
$('latency').addEventListener('change', () => hostConn.send({ type: 'set_latency', latencyMs: Number($('latency').value) }));
$('applySuggest').addEventListener('click', () => {
  $('latency').value = LIMITS.latencyManyClients;
  $('latLabel').textContent = `${LIMITS.latencyManyClients} ms`;
  hostConn.send({ type: 'set_latency', latencyMs: LIMITS.latencyManyClients });
});
$('globalTier').addEventListener('change', () => hostConn.send({ type: 'set_global_tier', tier: $('globalTier').value }));
$('calibBtn').addEventListener('click', () => {
  calibration = !calibration;
  clickPos = -1;
  hostConn.send({ type: 'calibration', on: calibration });
  $('calibBtn').textContent = calibration ? 'Stop click track' : 'Start click track';
  $('calibBtn').classList.toggle('on', calibration);
});

// Bulk actions
const bulk = (msg) => hostConn.send({ ...msg, deviceId: '*' });
$('muteAll').addEventListener('click', () => bulk({ type: 'set_mute', muted: true }));
$('unmuteAll').addEventListener('click', () => bulk({ type: 'set_mute', muted: false }));
$('allVolume').addEventListener('input', () => { $('allVolLabel').textContent = `${$('allVolume').value}%`; });
$('setAllVolume').addEventListener('click', () => bulk({ type: 'set_volume', volume: Number($('allVolume').value) / 100 }));
$('resyncAll').addEventListener('click', () => bulk({ type: 'resync' }));
$('kickAll').addEventListener('click', () => {
  if (confirm('Disconnect every device? They can rejoin after 10 seconds.')) bulk({ type: 'kick' });
});

// ------------------------------------------------------------------ play here too (local synced monitor)

let monitor = null;
$('playHere').addEventListener('change', async () => {
  if ($('playHere').checked) {
    const ctx = await createAudioContext();
    const conn = new WaveConnection({
      hello: () => ({ type: 'hello', role: 'client', name: 'Host laptop', deviceId: getDeviceId('wave.hostMonitorId'), ua: navigator.userAgent, capabilities: { platform: 'laptop' } }),
    });
    const player = new WavePlayer({ ctx, conn });
    conn.addEventListener('state', (e) => {
      const w = e.detail.welcome;
      if (w) { player.setVolume(w.volume); player.setMuted(w.muted); player.setDelay(w.delayMs); player.setLatency(w.targetLatencyMs); }
    });
    conn.addEventListener('message', (e) => {
      const m = e.detail;
      if (m.type === 'set_volume') player.setVolume(m.volume);
      if (m.type === 'set_mute') player.setMuted(m.muted);
      if (m.type === 'set_delay') player.setDelay(m.delayMs);
      if (m.type === 'set_latency') player.setLatency(m.latencyMs);
      if (m.type === 'resync') player.resync();
    });
    conn.start();
    player.start();
    const timer = setInterval(() => {
      const c = conn.clock;
      conn.send({ type: 'stats', ...player.snapshot(), rttMs: c.rtt, offsetMs: c.offset, jitterMs: c.jitter, rxKbps: 0 });
    }, 1000);
    monitor = { ctx, conn, player, timer };
  } else if (monitor) {
    clearInterval(monitor.timer);
    monitor.player.stop();
    monitor.conn.stop(true);
    monitor.ctx.close().catch(() => {});
    monitor = null;
  }
});

// ------------------------------------------------------------------ join info / QR

fetch('/api/info').then((r) => r.json()).then((info) => {
  $('qr').innerHTML = info.qrSvg;
  $('joinUrl').textContent = info.urls.primary;
  $('joinUrl').href = info.urls.primary;
  $('altUrls').textContent = info.urls.all.slice(1).map((u) => u.url).join('\n');
  $('altUrls').style.whiteSpace = 'pre-line';
  if (info.pinRequired) {
    $('pinInfo').classList.remove('hidden');
    $('pinInfo').textContent = 'Room PIN is required (set with --pin).';
  }
  $('copyUrl').addEventListener('click', () => navigator.clipboard?.writeText(info.urls.primary));
}).catch(() => { $('joinUrl').textContent = 'Could not load join info'; });

renderCapacityTable();

// ------------------------------------------------------------------ rendering: stream & capacity

function renderStream() {
  const st = serverState.stream?.state;
  const live = !!capture && st === 'live';
  $('streamDot').className = `dot ${live ? 'ok' : capture ? 'warn' : ''}`;
  $('streamText').textContent = live ? (calibration ? 'Live · calibration clicks' : 'Live') : capture ? 'Starting…' : 'Not capturing';
}

function renderCapacity() {
  const c = serverState.capacity || {};
  const devs = serverState.devices || [];
  $('clientCount').textContent = devs.length;
  $('mbpsPill').textContent = `${(c.totalMbps || 0).toFixed(1)} Mbps`;
  $('capTotal').textContent = (c.totalMbps || 0).toFixed(1);
  $('capProjected').textContent = (c.projectedMbps || 0).toFixed(1);
  $('capLimit').textContent = (c.limitMbps || 0).toFixed(0);
  $('capLimitSrc').textContent = `Mbps budget (${c.limitSource || 'default'})`;
  $('capCpu').textContent = `${Math.round(c.cpuPercent || 0)}%`;
  const load = Math.min(1.5, c.load || 0);
  $('capLoadLabel').textContent = `${Math.round(load * 100)}%`;
  $('capLoadBar').firstElementChild.style.width = `${Math.min(100, load * 100)}%`;
  $('capLoadBar').className = `bar ${load > 0.9 ? 'bad' : load > 0.75 ? 'warn' : 'ok'}`;
  const counts = { A: 0, B: 0, C: 0 };
  for (const d of devs) counts[d.tier] = (counts[d.tier] || 0) + 1;
  $('capTiers').textContent = `Tier A ×${counts.A}  ·  Tier B ×${counts.B}  ·  Tier C ×${counts.C}  ·  fan-out ${Math.round(c.fanoutUs || 0)} µs/frame  ·  RSS ${Math.round(c.rssMB || 0)} MB`;
  const box = $('capWarnings');
  box.innerHTML = '';
  for (const w of c.warnings || []) {
    const d = document.createElement('div');
    d.className = `notice ${w.level === 'error' ? 'error' : w.level === 'warn' ? 'warn' : 'info'}`;
    d.textContent = w.text;
    box.appendChild(d);
  }
  $('latencySuggest').classList.toggle('hidden', !c.suggestLatencyMs);
  if (document.activeElement !== $('latency') && serverState.stream?.targetLatencyMs) {
    $('latency').value = serverState.stream.targetLatencyMs;
    $('latLabel').textContent = `${serverState.stream.targetLatencyMs} ms`;
  }
  if (debug) {
    $('statsOverlay').classList.remove('hidden');
    $('statsOverlay').textContent = JSON.stringify({ capacity: c, stream: serverState.stream }, null, 1).slice(0, 1500);
  }
}

function renderCapacityTable() {
  const rows = [1, 3, 5, 8, 10, 15, 20];
  const mbps = (n, t) => ((n * tierWireKbps(t)) / 1000).toFixed(1);
  $('capTable').innerHTML = rows.map((n) => {
    const rec = n <= 6 ? 'A (any Wi-Fi)' : n <= 10 ? 'A on 5 GHz, else B' : n <= 15 ? 'B, C on weak links' : 'B on 5 GHz router, else C';
    return `<tr><td>${n}</td><td>${mbps(n, 0)}</td><td>${mbps(n, 1)}</td><td>${mbps(n, 2)}</td><td>${rec}</td></tr>`;
  }).join('');
}

// ------------------------------------------------------------------ rendering: devices

const rows = new Map(); // deviceId -> { tr, el }
const ICON = { iphone: '📱', ipad: '📱', android: '📱', 'android-tablet': '📱', 'android-app': '📱', 'ios-app': '📱', laptop: '💻', virtual: '🧪' };
$('filter').addEventListener('input', renderDevices);
$('sortBy').addEventListener('change', renderDevices);

function badness(d) {
  const cls = { severe: 4, bad: 3, ok: 1, good: 0, unknown: 0.5 }[d.health] ?? 0;
  return cls + (d.struggling ? 3 : 0) + (d.bufferHealth != null && d.bufferHealth < 0.5 ? 1.5 : 0) + (d.rttMs || 0) / 150 + (d.status === 'buffering' ? 1 : 0);
}

function renderDevices() {
  const devs = (serverState.devices || []).slice();
  const q = $('filter').value.trim().toLowerCase();
  const visible = devs.filter((d) => !q || `${d.name} ${d.type} ${d.ip} ${d.tier} ${d.status}`.toLowerCase().includes(q));
  const sort = $('sortBy').value;
  const cmp = {
    worst: (a, b) => badness(b) - badness(a),
    name: (a, b) => a.name.localeCompare(b.name),
    joined: (a, b) => b.joinedAt - a.joinedAt,
    rtt: (a, b) => (b.rttMs || 0) - (a.rttMs || 0),
    tier: (a, b) => a.tier.localeCompare(b.tier),
  }[sort];
  visible.sort(cmp);
  // Highlight up to 3 devices that actually have problems.
  const worst = new Set(devs.filter((d) => badness(d) >= 3).sort((a, b) => badness(b) - badness(a)).slice(0, 3).map((d) => d.deviceId));

  const tbody = $('deviceRows');
  const keep = new Set(visible.map((d) => d.deviceId));
  for (const [id, r] of rows) if (!keep.has(id)) { r.tr.remove(); rows.delete(id); }
  const interacting = tbody.contains(document.activeElement) || pointerDown;
  for (const d of visible) {
    let r = rows.get(d.deviceId);
    if (!r) { r = createRow(d.deviceId); rows.set(d.deviceId, r); tbody.appendChild(r.tr); }
    updateRow(r, d, worst.has(d.deviceId));
  }
  if (!interacting) for (const d of visible) tbody.appendChild(rows.get(d.deviceId).tr);
  $('emptyDevices').classList.toggle('hidden', visible.length > 0);
  renderAvailable();
}

let pointerDown = false;
document.addEventListener('pointerdown', () => { pointerDown = true; });
document.addEventListener('pointerup', () => { pointerDown = false; });

function createRow(id) {
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><div class="dname"><span class="ico"></span><span class="nm" title="Double-click to rename"></span></div><div class="dsub"></div></td>
    <td><span class="status"><span class="dot"></span><span class="st"></span></span><div class="dsub sync"></div></td>
    <td><span class="badge tb"></span> <select class="tiersel" title="Force a tier for this device">
      <option value="auto">auto</option><option value="A">A</option><option value="B">B</option><option value="C">C</option></select></td>
    <td class="mono rtt"></td>
    <td><div class="bufcell"><div class="bar"><i></i></div><span class="dsub mono buf"></span></div></td>
    <td class="mono rx"></td>
    <td class="mono drops"></td>
    <td><div class="volcell"><input type="range" min="0" max="150" class="vol"><button class="small iconbtn mute" title="Mute / unmute">🔊</button></div></td>
    <td class="delaycell"><input type="number" min="${LIMITS.delayMin}" max="${LIMITS.delayMax}" step="5" class="delay" title="Manual delay (ms)"></td>
    <td><div class="actions"><button class="small iconbtn resync" title="Resync this device">⟳</button><button class="small iconbtn danger kick" title="Kick (disconnect) this device">✕</button></div></td>`;
  const q = (s) => tr.querySelector(s);
  const el = {
    ico: q('.ico'), nm: q('.nm'), sub: q('.dsub'), dot: q('.status .dot'), st: q('.st'), sync: q('.sync'),
    tb: q('.tb'), tiersel: q('.tiersel'), rtt: q('.rtt'), bar: q('.bar'), buf: q('.buf'), rx: q('.rx'),
    drops: q('.drops'), vol: q('.vol'), mute: q('.mute'), delay: q('.delay'),
  };
  el.vol.addEventListener('change', () => hostConn.send({ type: 'set_volume', deviceId: id, volume: Number(el.vol.value) / 100 }));
  el.mute.addEventListener('click', () => hostConn.send({ type: 'set_mute', deviceId: id, muted: el.mute.dataset.muted !== '1' }));
  el.delay.addEventListener('change', () => hostConn.send({ type: 'set_delay', deviceId: id, delayMs: Number(el.delay.value) }));
  el.tiersel.addEventListener('change', () => hostConn.send({ type: 'set_tier', deviceId: id, tier: el.tiersel.value }));
  q('.resync').addEventListener('click', () => hostConn.send({ type: 'resync', deviceId: id }));
  q('.kick').addEventListener('click', () => hostConn.send({ type: 'kick', deviceId: id }));
  el.nm.addEventListener('dblclick', () => {
    const n = prompt('Rename device', el.nm.textContent);
    if (n && n.trim()) hostConn.send({ type: 'rename', deviceId: id, name: n.trim() });
  });
  return { tr, el };
}

function updateRow({ tr, el }, d, isWorst) {
  tr.classList.toggle('worst', isWorst);
  el.ico.textContent = ICON[d.type] || '🔈';
  el.nm.textContent = d.name;
  el.sub.textContent = `${d.type}${d.app !== 'web' ? ' app' : ''} · ${d.ip}`;
  const stCls = d.status === 'connected' ? (d.health === 'bad' || d.health === 'severe' ? 'warn' : 'ok') : d.status === 'buffering' ? 'warn' : 'bad';
  el.dot.className = `dot ${stCls}`;
  el.st.textContent = d.struggling ? 'struggling' : d.status;
  el.sync.textContent = d.syncErrorMs != null ? `sync ${d.syncErrorMs >= 0 ? '+' : ''}${d.syncErrorMs} ms · out ${d.outputLatencyMs ?? '–'} ms` : '';
  el.tb.textContent = d.tier;
  el.tb.className = `badge tb t${d.tier}`;
  if (document.activeElement !== el.tiersel) el.tiersel.value = d.forcedTier;
  el.rtt.textContent = d.rttMs != null ? `${Math.round(d.rttMs)} ms` : '–';
  const h = d.bufferHealth ?? 0;
  el.bar.firstElementChild.style.width = `${Math.round(h * 100)}%`;
  el.bar.className = `bar ${h > 0.7 ? 'ok' : h > 0.4 ? 'warn' : 'bad'}`;
  el.buf.textContent = d.bufferMs != null ? `${d.bufferMs} ms` : '–';
  el.rx.textContent = d.rxKbps != null ? `${d.rxKbps} kbps` : '–';
  el.drops.textContent = `${d.droppedFrames + d.serverDrops}${d.underruns ? ` · ${d.underruns} ur` : ''}`;
  el.drops.title = `client-side late/lost: ${d.droppedFrames}\nserver queue drops: ${d.serverDrops}\nunderruns: ${d.underruns}`;
  if (document.activeElement !== el.vol) el.vol.value = Math.round(d.volume * 100);
  el.mute.textContent = d.muted ? '🔇' : '🔊';
  el.mute.dataset.muted = d.muted ? '1' : '0';
  el.mute.classList.toggle('on', d.muted);
  if (document.activeElement !== el.delay) el.delay.value = d.delayMs;
}

function renderAvailable() {
  const list = $('availableList');
  const items = serverState.available || [];
  list.innerHTML = '';
  if (!items.length) {
    list.innerHTML = '<div class="tiny muted">None yet.</div>';
    return;
  }
  for (const d of items) {
    const div = document.createElement('div');
    div.className = 'item';
    const ago = d.lastSeen ? timeAgo(d.lastSeen) : 'never';
    div.innerHTML = '<div><div class="t"></div><div class="tiny muted"></div></div><button class="small">Forget</button>';
    div.querySelector('.t').textContent = `${ICON[d.type] || '🔈'} ${d.name}`;
    div.querySelector('.tiny').textContent = `${d.status} · seen ${ago} · tier ${d.forcedTier}`;
    div.querySelector('button').addEventListener('click', () => hostConn.send({ type: 'forget_device', deviceId: d.deviceId }));
    list.appendChild(div);
  }
}

function timeAgo(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return `${Math.round(s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function showCaptureError(text) {
  $('captureError').textContent = text;
  $('captureError').classList.remove('hidden');
}
function hideCaptureError() { $('captureError').classList.add('hidden'); }

window.addEventListener('beforeunload', () => { if (capture) hostConn.send({ type: 'stream_state', state: 'stopped' }); });
