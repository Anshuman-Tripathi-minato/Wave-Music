// Wave internet mode, listener side: find the host through the encrypted
// relay handshake, connect directly (WebRTC), sync the clock to the host and
// play every frame at captureTime + latency.

import { SignalChannel, parseRoom, randomId, rtcConfig, gatherComplete, connectionKind, unpackBundle } from './signal.js';
import { OpusDecoderStream, opusDecodeSupported } from './opus.js';
import { WavePlayer, createAudioContext, unlockIOSAudio } from '../shared/player.js';
import { ClockEstimator, nextPingDelayMs } from '../shared/clock.js';
import { parseFrame, FrameType, LIMITS } from '../shared/protocol.js';

const $ = (id) => document.getElementById(id);
const debug = new URLSearchParams(location.search).has('debug');
const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

const room = parseRoom(location.hash);
const deviceId = store.get('wave.deviceId', null) || (() => { const id = randomId(12); store.set('wave.deviceId', id); return id; })();
const myId = 'p-' + randomId(6);

let ctx = null;
let player = null;
let decoder = null;
let opusOk = false;
let signal = null;
let link = null; // current connection to the host
let state = 'idle'; // idle | seeking | connecting | connected | left
let seekingSince = 0;
let helloTimer = null;
let wakeLock = null;
let hostLive = false;
let codec = null;
let failures = 0;
let calibTaps = [];
let lastKind = { kind: '–', rttMs: null };
let resumeArmed = false;
const counters = { audioMsgs: 0, pongs: 0 };

/** The host's clock as seen from here (the WavePlayer's `conn`). */
class HostClock extends EventTarget {
  clock = new ClockEstimator();
  get synced() { return this.clock.synced; }
  serverNow() { return performance.now() + this.clock.offset; }
}
const hostClock = new HostClock();

// ------------------------------------------------------------------ init

$('nameInput').value = store.get('wave.name', defaultName());
if (!room) {
  $('badLink').classList.remove('hidden');
  $('joinView').classList.add('hidden');
}
$('joinBtn').addEventListener('click', join);
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
$('leaveBtn').addEventListener('click', () => leave('You left.'));
$('muteBtn').addEventListener('click', () => {
  if (!player) return;
  player.setMuted(!player.muted);
  sendCtl({ type: 'set_mute', muted: player.muted });
  renderMute();
});
let volTimer = null;
$('volume').addEventListener('input', () => {
  const v = Number($('volume').value) / 100;
  player?.setVolume(v);
  $('volLabel').textContent = `${Math.round(v * 100)}%`;
  clearTimeout(volTimer);
  volTimer = setTimeout(() => sendCtl({ type: 'set_volume', volume: v }), 250);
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
  if (!room) return;
  const name = $('nameInput').value.trim().slice(0, 40) || defaultName();
  store.set('wave.name', name);
  $('joinBtn').disabled = true;
  $('joinError').classList.add('hidden');
  try {
    // Everything that needs the tap's user activation comes first.
    ctx = await createAudioContext();
    unlockIOSAudio();
  } catch (err) {
    return joinError(`Sound could not start: ${err.message}`);
  }
  requestWakeLock();
  if (!window.isSecureContext || !window.RTCPeerConnection) {
    return joinError('Open the https:// link the host shared (this browser blocks direct connections on this page).');
  }
  opusOk = await opusDecodeSupported();
  player = new WavePlayer({ ctx, conn: hostClock });
  player.setLatency(250);
  player.start();
  $('deviceName').textContent = name;
  $('joinView').classList.add('hidden');
  $('playView').classList.remove('hidden');

  signal = new SignalChannel({ room, peerId: myId });
  signal.addEventListener('message', (e) => onSignal(e.detail));
  try {
    await signal.start();
  } catch (err) {
    leave(err.message);
    return;
  }
  seek();
}

function joinError(text) {
  $('joinError').textContent = text;
  $('joinError').classList.remove('hidden');
  $('joinBtn').disabled = false;
}

function leave(message) {
  state = 'left';
  clearInterval(helloTimer);
  closeLink();
  signal?.close();
  player?.stop();
  decoder?.close();
  try { wakeLock?.release(); } catch { /* ignore */ }
  ctx?.close().catch(() => {});
  ctx = null;
  player = null;
  $('playView').classList.add('hidden');
  $('joinView').classList.remove('hidden');
  $('joinBtn').disabled = false;
  if (message) {
    $('joinError').textContent = message;
    $('joinError').classList.remove('hidden');
  }
}

// ------------------------------------------------------------------ finding the host

function hello() {
  signal?.send({ kind: 'hello', name: $('deviceName').textContent, deviceId });
}

function seek() {
  if (state === 'left') return;
  state = 'seeking';
  seekingSince = Date.now();
  clearInterval(helloTimer);
  hello();
  helloTimer = setInterval(() => { if (state === 'seeking') hello(); }, 3000);
}

function onSignal(msg) {
  if (state === 'left') return;
  if (msg.kind === 'host-online' && state === 'seeking') hello();
  else if (msg.kind === 'offer' && msg.to === myId && (state === 'seeking' || state === 'connecting')) accept(msg);
  else if (msg.kind === 'full' && msg.to === myId) setNotice('error', 'The room is full (20 devices).');
  else if (msg.kind === 'kicked' && msg.to === myId) leave('The host removed this device.');
}

// ------------------------------------------------------------------ the direct link

async function accept(offer) {
  closeLink();
  state = 'connecting';
  clearInterval(helloTimer);
  const pc = new RTCPeerConnection(rtcConfig());
  const l = { pc, hostId: offer.from, channels: {}, pingTimer: null };
  link = l;
  pc.ondatachannel = (e) => wireChannel(l, e.channel);
  pc.onconnectionstatechange = () => {
    if (link !== l) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      failures = 0;
      clearNotice();
      connectionKind(pc).then((k) => { lastKind = k; });
    } else if (st === 'failed' || st === 'closed') {
      lost('Connection lost. Reconnecting…');
    } else if (st === 'disconnected') {
      setTimeout(() => { if (link === l && pc.connectionState === 'disconnected') lost('Connection lost. Reconnecting…'); }, 5000);
    }
  };
  l.timeout = setTimeout(() => {
    if (link === l && state !== 'connected') {
      failures++;
      lost(failures >= 2
        ? 'Cannot connect directly to the host. This network (some mobile carriers, office or school Wi-Fi) blocks device-to-device links. Try Wi-Fi, or switch the host to a different network. Still retrying…'
        : 'Connection is taking long. Retrying…');
    }
  }, 15000);
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gatherComplete(pc);
    if (link !== l) return;
    await signal.send({ kind: 'answer', to: offer.from, sdp: pc.localDescription.sdp });
  } catch {
    lost('Connection failed. Retrying…');
  }
}

function wireChannel(l, ch) {
  l.channels[ch.label] = ch;
  if (ch.label === 'audio') {
    ch.binaryType = 'arraybuffer';
    ch.onmessage = (e) => onAudio(e.data);
  } else if (ch.label === 'sync') {
    ch.onopen = () => schedulePing(l);
    ch.onmessage = (e) => onPong(e.data);
    if (ch.readyState === 'open') schedulePing(l);
  } else if (ch.label === 'ctl') {
    ch.onopen = () => {
      ch.send(JSON.stringify({ type: 'hello', name: $('deviceName').textContent, deviceId, caps: { opus: opusOk }, ua: navigator.userAgent }));
    };
    ch.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      onCtl(m);
    };
    ch.onclose = () => { if (link === l) lost('The host disconnected. Waiting for it…'); };
  }
}

function closeLink() {
  const l = link;
  link = null;
  if (!l) return;
  clearTimeout(l.timeout);
  clearTimeout(l.pingTimer);
  try { l.pc.close(); } catch { /* ignore */ }
}

function lost(message) {
  if (state === 'left') return;
  closeLink();
  setNotice('warn', message);
  // A host that comes back may be a new page (new clock): start clean.
  hostClock.clock.reset();
  player?.stop();
  player?.start();
  decoder?.close();
  decoder = null;
  hostLive = false;
  seek();
}

function sendCtl(msg) {
  const ch = link?.channels.ctl;
  if (ch && ch.readyState === 'open') ch.send(JSON.stringify(msg));
}

// ------------------------------------------------------------------ clock

function schedulePing(l) {
  clearTimeout(l.pingTimer);
  l.pingTimer = setTimeout(() => {
    if (link !== l) return;
    const ch = l.channels.sync;
    if (ch?.readyState === 'open') ch.send(JSON.stringify({ p: performance.now() }));
    schedulePing(l);
  }, nextPingDelayMs(hostClock.clock.count));
}

function onPong(data) {
  counters.pongs++;
  const t3 = performance.now();
  let m;
  try { m = JSON.parse(data); } catch { return; }
  if (!Number.isFinite(m.p) || !Number.isFinite(m.h)) return;
  hostClock.clock.addSample(m.p, m.h, m.h, t3);
}

// ------------------------------------------------------------------ audio

function onAudio(data) {
  counters.audioMsgs++;
  if (!player || typeof data === 'string') return;
  for (const bytes of unpackBundle(data)) {
    let f;
    try { f = parseFrame(bytes); } catch { player.stats.invalid++; continue; }
    if (f.type === FrameType.OPUS) {
      if (!decoder) decoder = new OpusDecoderStream((frame) => player?.ingest(frame));
      decoder.decode(f); // ignores the redundant copy
    } else {
      // Redundant copies of PCM frames are dropped by the jitter buffer.
      player.ingest(f);
    }
  }
}

// ------------------------------------------------------------------ host commands

function onCtl(m) {
  switch (m.type) {
    case 'welcome':
      state = 'connected';
      clearTimeout(link?.timeout);
      codec = m.codec;
      hostLive = !!m.live;
      if (typeof m.name === 'string') $('deviceName').textContent = m.name;
      player.setLatency(m.latencyMs);
      player.setDelay(m.delayMs || 0);
      player.setVolume(m.volume ?? 1);
      player.setMuted(!!m.muted);
      $('volume').value = Math.round((m.volume ?? 1) * 100);
      $('volLabel').textContent = `${Math.round((m.volume ?? 1) * 100)}%`;
      showCalibration(!!m.calibration);
      renderMute();
      renderCodec();
      break;
    case 'codec': codec = m.codec; renderCodec(); break;
    case 'set_latency': player.setLatency(m.latencyMs); break;
    case 'set_delay': player.setDelay(m.delayMs); break;
    case 'set_volume':
      player.setVolume(m.volume);
      $('volume').value = Math.round(m.volume * 100);
      $('volLabel').textContent = `${Math.round(m.volume * 100)}%`;
      break;
    case 'set_mute': player.setMuted(!!m.muted); renderMute(); break;
    case 'rename': $('deviceName').textContent = m.name; store.set('wave.name', m.name); break;
    case 'resync': player.resync(); break;
    case 'stream_state': hostLive = !!m.live; break;
    case 'calibration': showCalibration(!!m.on); break;
    case 'kick': leave('The host removed this device.'); break;
    case 'host_leaving': lost('The host closed the page. Waiting for it to come back…'); break;
    default: break;
  }
}

// ------------------------------------------------------------------ stats & status

setInterval(() => {
  if (!player) return;
  const s = player.snapshot();
  if (state === 'connected') {
    sendCtl({
      type: 'stats', ...s, synced: hostClock.synced, clockRttMs: Math.round(hostClock.clock.rtt * 10) / 10,
      audioState: ctx?.state, decodeErrors: decoder?.errors || 0,
    });
  }
  renderStatus(s);
  if (link?.pc && state === 'connected' && Math.random() < 0.34) connectionKind(link.pc).then((k) => { lastKind = k; });
  if (!$('statsOverlay').classList.contains('hidden')) {
    $('statsOverlay').textContent = [
      `state        ${state}${hostLive ? ' · live' : ''}`,
      `link         ${lastKind.kind}${lastKind.rttMs != null ? ` · rtt ${lastKind.rttMs.toFixed(0)} ms` : ''}`,
      `codec        ${codec || '–'}${opusOk ? '' : ' (no Opus decoder)'}`,
      `clock        ${hostClock.synced ? 'synced' : 'syncing'} · rtt ${hostClock.clock.rtt.toFixed(1)} ms · jitter ${hostClock.clock.jitter.toFixed(1)} ms`,
      `latency      ${s.targetLatencyMs} ms · delay ${player.delayMs} ms · out ${s.outputLatencyMs} ms`,
      `transit p98  ${s.transitP98Ms != null ? s.transitP98Ms.toFixed(0) + ' ms' : '–'}`,
      `buffer       ${s.bufferMs} ms`,
      `sync error   ${s.syncErrorMs} ms · rate ${s.rate.toFixed(4)}`,
      `frames       ${s.framesReceived} · dropped ${s.droppedFrames} · underruns ${s.underruns} · resyncs ${s.resyncs}`,
    ].join('\n');
  }
}, 1000);

function renderStatus(s) {
  let text = 'Connecting…';
  let cls = 'warn';
  if (ctx && ctx.state !== 'running') {
    text = 'Audio paused — tap to resume';
    cls = 'bad';
    if (!resumeArmed) {
      resumeArmed = true;
      document.body.addEventListener('click', () => { resumeArmed = false; ctx?.resume().then(() => player?.resync()); }, { once: true });
    }
  } else if (state === 'seeking') {
    text = Date.now() - seekingSince > 9000 ? 'Waiting for the host… (is the host page open?)' : 'Looking for the host…';
  } else if (state === 'connecting') {
    text = 'Connecting directly…';
  } else if (state === 'connected') {
    if (!hostLive) text = 'Connected · waiting for music';
    else if (!hostClock.synced) text = 'Syncing clock…';
    else if (s.playing && s.bufferMs > 10) { text = 'In sync'; cls = 'ok'; }
    else text = 'Buffering…';
  }
  $('statusText').textContent = text;
  $('statusDot').className = `dot ${cls}`;
  document.querySelector('.viz').classList.toggle('live', cls === 'ok' && !player?.muted);
  const health = Math.min(1, s.bufferMs / Math.max(40, s.targetLatencyMs * 0.5));
  $('bufBar').firstElementChild.style.width = `${Math.round(health * 100)}%`;
  $('bufBar').className = `bar ${health > 0.7 ? 'ok' : health > 0.4 ? 'warn' : 'bad'}`;
  $('bufLabel').textContent = `${s.bufferMs} ms`;
}

function renderMute() {
  $('muteBtn').textContent = player?.muted ? 'Unmute' : 'Mute';
  $('muteBtn').classList.toggle('on', !!player?.muted);
}

function renderCodec() {
  const b = $('codecBadge');
  b.textContent = codec === 'opus' ? 'Opus' : codec === 'pcm' ? 'PCM' : '–';
  b.className = `badge ${codec === 'opus' ? 'tA' : 'tC'}`;
  b.title = codec === 'opus' ? 'Opus 48 kHz stereo' : 'Uncompressed 24 kHz mono (this browser cannot decode Opus)';
}

function setNotice(level, text) {
  const box = $('notices');
  box.innerHTML = '';
  const d = document.createElement('div');
  d.className = `notice ${level}`;
  d.textContent = text;
  box.appendChild(d);
}
function clearNotice() { $('notices').innerHTML = ''; }

async function requestWakeLock() {
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    $('wakeNote').textContent = 'Screen will stay on while Wave is playing.';
  } catch { /* unsupported or denied */ }
}

// ------------------------------------------------------------------ calibration

function showCalibration(on) {
  $('calibCard').classList.toggle('hidden', !on);
  calibTaps = [];
  $('calibStatus').textContent = '0 / 8 taps';
}

function onCalibrationTap(e) {
  e.preventDefault();
  if (!hostClock.synced || !player) return;
  // Clicks are captured at host times k*1000 ms and should be heard at
  // k*1000 + latency + delay; a tap's distance from that is this device's error.
  const hostTap = hostClock.serverNow();
  const shift = player.targetLatencyMs + player.delayMs;
  const k = Math.round((hostTap - shift) / 1000);
  calibTaps.push(hostTap - (k * 1000 + shift));
  $('calibStatus').textContent = `${calibTaps.length} / 8 taps`;
  if (calibTaps.length >= 8) {
    const sorted = calibTaps.slice(-8).sort((a, b) => a - b);
    const med = (sorted[3] + sorted[4]) / 2;
    const newDelay = Math.round(Math.max(LIMITS.delayMin, Math.min(LIMITS.delayMax, player.delayMs - med)));
    player.setDelay(newDelay);
    sendCtl({ type: 'set_delay', delayMs: newDelay });
    $('calibStatus').textContent = `Done: delay set to ${newDelay} ms. Tap 8 more to refine.`;
    calibTaps = [];
  }
}

function defaultName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Device';
}

// For automated end-to-end tests.
window.__wave = { join, counters, get decoder() { return decoder; }, get player() { return player; }, get state() { return state; }, hostClock };
