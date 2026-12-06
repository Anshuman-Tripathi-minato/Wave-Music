// Wave internet mode, host side. No server: this page captures audio, encodes
// it once with Opus and sends the same packets straight to every listener over
// WebRTC data channels. Public MQTT relays are used only to swap the
// (encrypted) connection offers. This device's clock is the shared clock.

import {
  SignalChannel, newRoom, parseRoom, roomHash, randomId, rtcConfig, LOSSY, gatherComplete, connectionKind, packBundle,
} from './signal.js';
import { OpusEncoderStream, opusEncodeSupported, OPUS_DELAY_MS } from './opus.js';
import { toSvg } from '../vendor/qrcode.mjs';
import { encodeFrame, parseFrame, FrameType, OPUS_TIER, LIMITS, cleanString, clampNum } from '../shared/protocol.js';
import { CaptureStamper } from '../shared/stamper.js';
import { ClickTrack } from '../shared/clicks.js';
import { LatencyController } from '../shared/latency.js';
import { WavePlayer } from '../shared/player.js';
import { downmixToMono, Decimator2 } from '../shared/dsp.js';

const $ = (id) => document.getElementById(id);
const MAX_PEERS = 20;
const CONNECT_TIMEOUT_MS = 20000;
const AUDIO_BACKLOG_BYTES = 24 * 1024; // ~0.5 s at 96 kbps with redundancy

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

/** The shared clock: monotonic, in ms. */
const hostNow = () => performance.timeOrigin + performance.now();

// ------------------------------------------------------------------ room & link

let room = store.get('wave.p2p.room', null);
if (!room || !parseRoom(roomHash(room))) {
  room = newRoom();
  store.set('wave.p2p.room', room);
}
const joinUrl = () => new URL('join.html', location.href.split('#')[0]).href + roomHash(room);

function renderInvite() {
  const url = joinUrl();
  $('joinUrl').textContent = url.replace(/^https?:\/\//, '');
  $('joinUrl').href = url;
  Promise.resolve(toSvg(url)).then((svg) => { if (url === joinUrl()) $('qr').innerHTML = svg; }).catch(() => { $('qr').textContent = ''; });
}
renderInvite();
if (/^(localhost|127\.|\[::1\])/.test(location.hostname) || location.protocol !== 'https:') {
  addNoteLater('This page is opened from this computer, so the link works only here. Phones need the https:// copy of Wave (for example on GitHub Pages, see the README).');
}

$('copyUrl').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(joinUrl());
    flash($('copyUrl'), 'Copied');
  } catch {
    prompt('Copy this link', joinUrl());
  }
});
$('shareUrl').addEventListener('click', async () => {
  if (navigator.share) {
    try { await navigator.share({ title: 'Wave Music', text: 'Join my Wave Music room', url: joinUrl() }); } catch { /* cancelled */ }
  } else {
    $('copyUrl').click();
  }
});
$('newRoom').addEventListener('click', async () => {
  if (peers.size && !confirm('Start a new room? Connected devices are disconnected and the old link stops working.')) return;
  for (const p of [...peers.values()]) removePeer(p, 'new room');
  room = newRoom();
  store.set('wave.p2p.room', room);
  renderInvite();
  await startSignal();
});

function flash(btn, text) {
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => { btn.textContent = old; }, 1200);
}

// ------------------------------------------------------------------ signaling

const hostId = 'h-' + randomId(6);
let signal = null;

async function startSignal() {
  signal?.close();
  const s = new SignalChannel({ room, peerId: hostId });
  signal = s;
  setRelay('warn', 'Connecting to relays…');
  s.addEventListener('brokers', (e) => {
    if (signal !== s) return;
    setRelay(e.detail ? 'ok' : 'bad', e.detail ? `${e.detail} relay${e.detail > 1 ? 's' : ''}` : 'Relays offline');
  });
  s.addEventListener('message', (e) => { if (signal === s) onSignal(e.detail); });
  try {
    await s.start();
    setRelay('ok', `${s.connectedCount} relay${s.connectedCount > 1 ? 's' : ''}`);
    // Listeners already waiting on the link connect right away.
    s.send({ kind: 'host-online' });
  } catch (err) {
    setRelay('bad', 'No relay');
    showError(err.message);
  }
}

function setRelay(cls, text) {
  $('relayDot').className = `dot ${cls}`;
  $('relayText').textContent = text;
}

function onSignal(msg) {
  if (msg.kind === 'hello') onHello(msg);
  else if (msg.kind === 'answer') onAnswer(msg);
}

// ------------------------------------------------------------------ peers

/** id -> peer. A peer is one listening device (one RTCPeerConnection). */
const peers = new Map();
const kicked = new Set(); // deviceIds removed by the host in this session
const saved = store.get('wave.p2p.devices', {});
const notes = [];

function onHello(msg) {
  const deviceId = cleanString(msg.deviceId, 64, '');
  if (!deviceId) return;
  if (kicked.has(deviceId)) { signal.send({ kind: 'kicked', to: msg.from }); return; }
  const existing = peers.get(msg.from);
  if (existing && (existing.state === 'connected' || Date.now() - existing.createdAt < CONNECT_TIMEOUT_MS)) return;
  if (existing) removePeer(existing, 'retry');
  // Same device on a new page load: replace the old connection.
  for (const p of peers.values()) if (p.deviceId === deviceId) removePeer(p, 'replaced');
  if (peers.size >= MAX_PEERS) { signal.send({ kind: 'full', to: msg.from }); return; }
  createPeer(msg.from, deviceId, cleanString(msg.name, 40, 'Device'));
}

async function createPeer(id, deviceId, name) {
  const pc = new RTCPeerConnection(rtcConfig());
  const s = saved[deviceId] || {};
  const peer = {
    id, deviceId, pc, name: s.name || name, state: 'connecting', createdAt: Date.now(), connectedAt: 0,
    codec: null, ready: false, stats: null, statsAt: 0, kind: '–', rttMs: null, localDrops: 0,
    volume: clampNum(s.volume, 0, LIMITS.volumeMax, 1), muted: !!s.muted, delayMs: clampNum(s.delayMs, LIMITS.delayMin, LIMITS.delayMax, 0),
  };
  peers.set(id, peer);
  peer.audio = pc.createDataChannel('audio', LOSSY);
  peer.sync = pc.createDataChannel('sync', LOSSY);
  peer.ctl = pc.createDataChannel('ctl');
  peer.audio.binaryType = 'arraybuffer';

  peer.sync.onmessage = (e) => {
    const h = hostNow();
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (typeof m.p === 'number' && peer.sync.readyState === 'open') peer.sync.send(JSON.stringify({ p: m.p, h }));
  };
  peer.ctl.onmessage = (e) => {
    if (typeof e.data !== 'string' || e.data.length > 8192) return;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onCtl(peer, m);
  };
  peer.ctl.onclose = () => removePeer(peer, 'closed');
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    if (st === 'connected') {
      peer.state = 'connected';
      peer.connectedAt = Date.now();
      refreshKind(peer);
    } else if (st === 'failed' || st === 'closed') {
      removePeer(peer, st);
    } else if (st === 'disconnected') {
      peer.state = 'unstable';
      setTimeout(() => { if (pc.connectionState === 'disconnected') removePeer(peer, 'lost'); }, 8000);
    }
    renderPeers();
  };
  peer.timeout = setTimeout(() => {
    if (peer.state === 'connecting') {
      addNote(`${peer.name} could not connect directly. Their network (often strict mobile carriers or office Wi-Fi) blocks peer-to-peer links. Try Wi-Fi or a different network on that device.`);
      removePeer(peer, 'timeout');
    }
  }, CONNECT_TIMEOUT_MS);
  renderPeers();

  try {
    await pc.setLocalDescription(await pc.createOffer());
    await gatherComplete(pc);
    if (!peers.has(id)) return;
    await signal.send({ kind: 'offer', to: id, sdp: pc.localDescription.sdp });
  } catch (err) {
    removePeer(peer, 'offer failed');
  }
}

async function onAnswer(msg) {
  const peer = peers.get(msg.from);
  if (!peer || peer.pc.signalingState !== 'have-local-offer' || typeof msg.sdp !== 'string') return;
  try {
    await peer.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
  } catch {
    removePeer(peer, 'bad answer');
  }
}

function removePeer(peer, why) {
  if (peers.get(peer.id) !== peer) return;
  peers.delete(peer.id);
  clearTimeout(peer.timeout);
  try { peer.pc.close(); } catch { /* ignore */ }
  peer.row?.remove();
  renderPeers();
  if (why && !['retry', 'replaced', 'new room', 'kicked'].includes(why) && peer.ready) addNote(`${peer.name} left (${why}).`);
}

function sendCtl(peer, msg) {
  if (peer.ctl.readyState === 'open') peer.ctl.send(JSON.stringify(msg));
}
function broadcastCtl(msg) {
  for (const p of peers.values()) if (p.ready) sendCtl(p, msg);
}

function onCtl(peer, m) {
  switch (m.type) {
    case 'hello': {
      peer.name = saved[peer.deviceId]?.name || cleanString(m.name, 40, peer.name);
      peer.ua = cleanString(m.ua, 200, '');
      peer.codec = m.caps?.opus && encoderOk ? 'opus' : 'pcm';
      peer.ready = true;
      sendCtl(peer, {
        type: 'welcome', name: peer.name, codec: peer.codec, latencyMs: latency, volume: peer.volume, muted: peer.muted,
        delayMs: peer.delayMs, live: !!capture, calibration: clicksOn,
      });
      break;
    }
    case 'stats':
      peer.stats = {
        bufferMs: clampNum(m.bufferMs, 0, 10000, 0),
        droppedFrames: clampNum(m.droppedFrames, 0, 1e9, 0),
        framesReceived: clampNum(m.framesReceived, 0, 1e9, 0),
        transitP98Ms: Number.isFinite(m.transitP98Ms) ? clampNum(m.transitP98Ms, -1000, 10000, null) : null,
        playing: !!m.playing,
        synced: !!m.synced,
        clockRttMs: clampNum(m.clockRttMs, 0, 10000, 0),
        syncErrorMs: clampNum(m.syncErrorMs, -10000, 10000, 0),
        audioState: cleanString(m.audioState, 20, ''),
      };
      peer.statsAt = Date.now();
      break;
    case 'set_volume': peer.volume = clampNum(m.volume, 0, LIMITS.volumeMax, peer.volume); remember(peer); break;
    case 'set_mute': peer.muted = !!m.muted; remember(peer); break;
    case 'set_delay': peer.delayMs = clampNum(m.delayMs, LIMITS.delayMin, LIMITS.delayMax, peer.delayMs); remember(peer); break;
    default: break;
  }
}

function remember(peer) {
  saved[peer.deviceId] = { name: peer.name, volume: peer.volume, muted: peer.muted, delayMs: peer.delayMs, seen: Date.now() };
  const ids = Object.keys(saved);
  if (ids.length > 100) {
    ids.sort((a, b) => (saved[a].seen || 0) - (saved[b].seen || 0)).slice(0, ids.length - 100).forEach((k) => delete saved[k]);
  }
  store.set('wave.p2p.devices', saved);
}

async function refreshKind(peer) {
  const k = await connectionKind(peer.pc);
  peer.kind = k.kind;
  peer.rttMs = k.rttMs;
}

// ------------------------------------------------------------------ capture

let encoderOk = false;
let ctx = null;
let workletLoaded = false;
let capture = null; // { node, source, stop() }
let encoder = null;
let localPlayer = null;
const stamper = new CaptureStamper(hostNow);
const clicks = new ClickTrack();
let clicksOn = false;
const decim = new Decimator2();
const captureTimes = new Map(); // seq -> capture time, for encoder output
const lastSent = { opus: null, pcm: null };
let framesSent = 0;
let bytesUp = 0;
let upKbps = 0;
let lastPeak = [0, 0];
let wakeLock = null;
let source = 'tab';
let latency = 250;
const latencyCtl = new LatencyController({ initialMs: latency });
let autoLatency = true;
let mediaElSource = null;
let playlist = [];
let playlistIndex = 0;

for (const b of document.querySelectorAll('.seg button')) {
  b.addEventListener('click', () => {
    if (capture) return;
    source = b.dataset.src;
    for (const o of document.querySelectorAll('.seg button')) o.classList.toggle('on', o === b);
    $('srcTab').classList.toggle('hidden', source !== 'tab');
    $('srcFile').classList.toggle('hidden', source !== 'file');
    $('srcTone').classList.toggle('hidden', source !== 'tone');
    $('srcInput').classList.toggle('hidden', source !== 'input');
    if (source === 'input') listInputs();
  });
}

// ------------------------------------------------------------------ app / system sound (input devices)

const isLoopback = (label) => /system sound|monitor|stereo mix|what u hear|blackhole|soundflower|vb-audio|cable output/i.test(label);

/** Fill the input picker. Labels need microphone permission once, so ask for it when they are blank. */
async function listInputs(askPermission = true) {
  const sel = $('inputDevice');
  if (!navigator.mediaDevices?.enumerateDevices) { sel.innerHTML = '<option value="">Not supported here</option>'; return; }
  let devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  if (askPermission && devs.length && devs.every((d) => !d.label)) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
      devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    } catch {
      sel.innerHTML = '<option value="">Allow microphone access to list devices</option>';
      return;
    }
  }
  // Loopback ("Monitor of …") devices first: they carry what the computer plays.
  devs.sort((a, b) => Number(isLoopback(b.label)) - Number(isLoopback(a.label)));
  const savedId = store.get('wave.p2p.input', '');
  sel.innerHTML = '';
  for (const d of devs) {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = (isLoopback(d.label) ? '🔊 ' : '🎤 ') + (d.label || 'Input device');
    sel.appendChild(o);
  }
  if (!devs.length) sel.innerHTML = '<option value="">No input devices found</option>';
  else sel.value = devs.some((d) => d.deviceId === savedId) ? savedId : devs[0].deviceId;
  if (devs.length && !devs.some((d) => isLoopback(d.label))) {
    showError(/Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)
      ? 'Chrome on Linux hides your speakers’ output. Run this once in a terminal, in the Wave Music folder: ./scripts/linux-system-sound.sh --install  then press “Refresh list” and pick “Wave - system sound”.'
      : 'No system-sound device found, so only microphones are listed. Windows: enable “Stereo Mix” in Sound settings → Recording. macOS: install BlackHole and route your output to it.');
  } else {
    hideError();
  }
}
$('inputRefresh').addEventListener('click', () => listInputs());
$('inputDevice').addEventListener('change', () => store.set('wave.p2p.input', $('inputDevice').value));
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (source === 'input' && !capture) listInputs(false); });
if (!navigator.mediaDevices?.getDisplayMedia) {
  // Phones and tablets cannot share tab audio: start on the file source.
  document.querySelector('.seg button[data-src="file"]').click();
}

$('fileInput').addEventListener('change', () => {
  playlist = [...$('fileInput').files];
  playlistIndex = 0;
  loadTrack();
});
$('filePlayer').addEventListener('ended', () => {
  if (playlist.length > 1 || $('filePlayer').loop) {
    playlistIndex = (playlistIndex + 1) % playlist.length;
    loadTrack(true);
  }
});
function loadTrack(play) {
  const f = playlist[playlistIndex];
  if (!f) return;
  const el = $('filePlayer');
  if (el.src) URL.revokeObjectURL(el.src);
  el.src = URL.createObjectURL(f);
  $('fileName').textContent = `${playlistIndex + 1}/${playlist.length} · ${f.name}`;
  if (play) el.play().catch(() => {});
}

$('startBtn').addEventListener('click', start);
$('stopBtn').addEventListener('click', () => stop('Stopped.'));

async function ensureContext() {
  if (!ctx) {
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  }
  if (ctx.state !== 'running') await ctx.resume();
  if (!workletLoaded) {
    await ctx.audioWorklet.addModule(new URL('../host/capture-worklet.js', import.meta.url));
    workletLoaded = true;
  }
  return ctx;
}

async function start() {
  hideError();
  if (!window.isSecureContext) return showError('Open this page over https:// (or http://localhost). Browsers allow audio capture and encryption only on secure pages.');
  if (!window.RTCPeerConnection) return showError('This browser does not support WebRTC.');
  let input;
  let cleanup = () => {};
  try {
    if (source === 'tab') {
      // getDisplayMedia must be the first await, to keep the click's user activation.
      const stream = await pickTabAudio();
      if (!stream) return;
      await ensureContext();
      const track = stream.getAudioTracks()[0];
      input = ctx.createMediaStreamSource(new MediaStream([track]));
      track.addEventListener('ended', () => stop('Sharing ended (the tab was closed or you clicked “Stop sharing”).'));
      cleanup = () => stream.getTracks().forEach((t) => t.stop());
      $('captureStats').textContent = `Capturing: ${track.label || 'tab audio'}`;
    } else if (source === 'input') {
      const deviceId = $('inputDevice').value;
      if (!deviceId) return showError('Choose a sound device first (on Linux: “Monitor of …”).');
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: deviceId }, channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 },
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        },
      });
      await ensureContext();
      const track = stream.getAudioTracks()[0];
      input = ctx.createMediaStreamSource(stream);
      track.addEventListener('ended', () => stop('The sound device was disconnected.'));
      cleanup = () => stream.getTracks().forEach((t) => t.stop());
      store.set('wave.p2p.input', deviceId);
      $('captureStats').textContent = `Capturing: ${track.label || 'sound device'}`;
      // The computer's own speakers already play this sound: don't add a second, delayed copy.
      if (isLoopback(track.label) && $('playHere').checked) {
        $('playHere').checked = false;
        addNote('“Also play on this device” was turned off: this computer already plays the sound itself.');
      }
    } else if (source === 'file') {
      const el = $('filePlayer');
      if (!el.src) return showError('Choose a music file first.');
      await ensureContext();
      if (!mediaElSource) mediaElSource = ctx.createMediaElementSource(el);
      input = mediaElSource;
      el.play().catch(() => {});
      cleanup = () => el.pause();
    } else {
      await ensureContext();
      const src = ctx.createBufferSource();
      src.buffer = makeToneLoop(ctx);
      src.loop = true;
      src.start();
      input = src;
      cleanup = () => { try { src.stop(); } catch { /* ignore */ } };
    }
  } catch (err) {
    cleanup();
    return showError(`Could not start: ${err.message}`);
  }

  encoderOk = await opusEncodeSupported();
  encoder?.close();
  encoder = encoderOk ? new OpusEncoderStream(onOpusPacket, { bitrate: Number($('bitrate').value) }) : null;
  if (!encoderOk) addNote('This browser cannot encode Opus, so devices get lighter uncompressed audio (24 kHz mono). Desktop Chrome or Edge as host gives full quality.');
  for (const p of peers.values()) if (p.ready && !encoderOk && p.codec === 'opus') { p.codec = 'pcm'; sendCtl(p, { type: 'codec', codec: 'pcm' }); }

  const gain = ctx.createGain();
  gain.gain.value = Number($('globalVolume').value) / 100;
  const node = new AudioWorkletNode(ctx, 'wave-capture', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit',
  });
  const sink = ctx.createGain();
  sink.gain.value = 0; // keeps the graph running without sound; listeners (and "play here") get it in sync
  input.connect(gain).connect(node).connect(sink).connect(ctx.destination);
  node.port.onmessage = (e) => onBlock(e.data);
  stamper.reset();
  decim.reset();
  clicks.reset();
  lastSent.opus = lastSent.pcm = null;
  capture = {
    gain,
    stop() {
      node.port.onmessage = null;
      try { input.disconnect(); } catch { /* ignore */ }
      gain.disconnect();
      node.disconnect();
      sink.disconnect();
      cleanup();
    },
  };
  setPlayHere($('playHere').checked);
  $('startBtn').disabled = true;
  $('stopBtn').disabled = false;
  for (const b of document.querySelectorAll('.seg button')) b.disabled = true;
  broadcastCtl({ type: 'stream_state', live: true });
  requestWakeLock();
  renderStream();
}

async function pickTabAudio() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showError('This browser cannot share tab audio (phones cannot). Use “Music file” instead, or desktop Chrome/Edge.');
    return null;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: $('suppressLocal').checked },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (err) {
    showError(err.name === 'NotAllowedError' ? 'Sharing was cancelled.' : `Could not share: ${err.message}`);
    return null;
  }
  for (const v of stream.getVideoTracks()) v.stop();
  if (!stream.getAudioTracks().length) {
    stream.getTracks().forEach((t) => t.stop());
    showError(/Linux|Mac OS X/.test(navigator.userAgent) && !/Android|iPhone|iPad/.test(navigator.userAgent)
      ? 'No audio was shared. On Linux and Mac, Chrome shares sound only from a Chrome TAB (not a window or the screen). For VLC or other apps, choose “App / system sound” instead.'
      : 'No audio was shared. Start again, choose the TAB that plays music and tick “Share tab audio”.');
    return null;
  }
  return stream;
}

function stop(message) {
  if (!capture) return;
  capture.stop();
  capture = null;
  setPlayHere(false);
  $('startBtn').disabled = false;
  $('stopBtn').disabled = true;
  for (const b of document.querySelectorAll('.seg button')) b.disabled = false;
  $('meterL').style.width = '0';
  $('meterR').style.width = '0';
  $('captureStats').textContent = message || '';
  broadcastCtl({ type: 'stream_state', live: false });
  try { wakeLock?.release(); } catch { /* ignore */ }
  wakeLock = null;
  renderStream();
}

function onBlock({ pcm, index, peakL, peakR }) {
  if (!capture) return;
  lastPeak = [Math.max(peakL, lastPeak[0] * 0.85), Math.max(peakR, lastPeak[1] * 0.85)];
  const { seq, captureTimeMs } = stamper.stamp(index, (ctx.baseLatency || 0) * 1000);
  const samples = new Int16Array(pcm);
  if (clicksOn) clicks.write(samples, captureTimeMs);

  // Opus output is OPUS_DELAY_MS behind its input; the uncompressed paths
  // are shifted by the same amount so every device lines up.
  const pcmTime = captureTimeMs + (encoder ? OPUS_DELAY_MS : 0);
  if (localPlayer) {
    localPlayer.ingest(parseFrame(encodeFrame({ tier: 0, seq, captureTimeMs: pcmTime, channels: 2, sampleRate: 48000, payload: samples })));
  }
  let needPcm = false;
  for (const p of peers.values()) if (p.codec === 'pcm') { needPcm = true; break; }
  if (needPcm) {
    const low = decim.process(downmixToMono(samples));
    sendAudio('pcm', encodeFrame({ tier: 2, seq, captureTimeMs: pcmTime, channels: 1, sampleRate: 24000, payload: low }));
  }
  if (encoder) {
    captureTimes.set(seq, captureTimeMs);
    if (captureTimes.size > 200) captureTimes.delete(captureTimes.keys().next().value);
    encoder.encode(samples, seq);
  }
}

function onOpusPacket(seq, bytes) {
  const captureTimeMs = captureTimes.get(seq);
  if (captureTimeMs === undefined) return;
  captureTimes.delete(seq);
  sendAudio('opus', encodeFrame({
    type: FrameType.OPUS, tier: OPUS_TIER, seq, captureTimeMs, channels: 2, sampleRate: 48000, payload: bytes,
  }));
}

/** Encode-once fan-out: one bundle (this frame + the previous one) is sent to every peer on that codec. */
function sendAudio(codec, frame) {
  const prev = lastSent[codec];
  lastSent[codec] = frame;
  const bundle = packBundle(prev ? [frame, prev] : [frame]);
  for (const p of peers.values()) {
    if (p.codec !== codec || !p.ready || p.audio.readyState !== 'open') continue;
    if (p.audio.bufferedAmount > AUDIO_BACKLOG_BYTES) { p.localDrops++; continue; }
    try {
      p.audio.send(bundle);
      bytesUp += bundle.byteLength;
    } catch { p.localDrops++; }
  }
  if (codec === 'opus' || !encoder) framesSent++;
}

/** A soft plucked chord pattern (sharp attacks make sync easy to judge). */
function makeToneLoop(c) {
  const rate = c.sampleRate;
  const notes = [261.63, 329.63, 392.0, 523.25, 392.0, 329.63, 293.66, 349.23];
  const beat = 0.375;
  const len = Math.round(rate * beat * notes.length);
  const buf = c.createBuffer(2, len, rate);
  const L = buf.getChannelData(0);
  const R = buf.getChannelData(1);
  notes.forEach((f, k) => {
    const start = Math.round(k * beat * rate);
    for (let i = 0; i < beat * rate * 1.6 && start + i < len; i++) {
      const t = i / rate;
      const env = Math.min(1, i / 48) * Math.exp(-t * 6);
      const v = env * 0.28 * (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t));
      L[start + i] += v * (k % 2 ? 0.7 : 1);
      R[start + i] += v * (k % 2 ? 1 : 0.7);
    }
  });
  return buf;
}

// ------------------------------------------------------------------ play on this device

const localConn = Object.assign(new EventTarget(), { synced: true, serverNow: hostNow, clock: { offset: performance.timeOrigin } });

function setPlayHere(on) {
  if (on && capture && !localPlayer) {
    localPlayer = new WavePlayer({ ctx, conn: localConn });
    localPlayer.setLatency(latency);
    localPlayer.start();
  } else if (!on && localPlayer) {
    localPlayer.stop();
    localPlayer = null;
  }
}
$('playHere').addEventListener('change', () => setPlayHere($('playHere').checked));

// ------------------------------------------------------------------ controls

$('globalVolume').addEventListener('input', () => {
  const v = Number($('globalVolume').value) / 100;
  $('gvolLabel').textContent = `${Math.round(v * 100)}%`;
  if (capture) capture.gain.gain.setTargetAtTime(v, ctx.currentTime, 0.03);
});
$('latency').addEventListener('input', () => { $('latLabel').textContent = `${$('latency').value} ms`; });
$('latency').addEventListener('change', () => {
  autoLatency = false;
  $('autoLatency').checked = false;
  applyLatency(Number($('latency').value));
});
$('autoLatency').addEventListener('change', () => {
  autoLatency = $('autoLatency').checked;
  if (autoLatency) latencyCtl.current = latency;
});
$('bitrate').addEventListener('change', () => {
  if (capture && encoder) {
    encoder.close();
    encoder = new OpusEncoderStream(onOpusPacket, { bitrate: Number($('bitrate').value) });
  }
});
$('calibBtn').addEventListener('click', () => {
  clicksOn = !clicksOn;
  clicks.reset();
  $('calibBtn').textContent = clicksOn ? 'Stop click track' : 'Start click track';
  $('calibBtn').classList.toggle('on', clicksOn);
  broadcastCtl({ type: 'calibration', on: clicksOn });
});
$('muteAll').addEventListener('click', () => { for (const p of peers.values()) setPeer(p, { muted: true }); });
$('unmuteAll').addEventListener('click', () => { for (const p of peers.values()) setPeer(p, { muted: false }); });
$('resyncAll').addEventListener('click', () => { broadcastCtl({ type: 'resync' }); localPlayer?.resync(); });

function applyLatency(ms) {
  latency = Math.round(clampNum(ms, LIMITS.latencyAutoMin, LIMITS.latencyMax, latency));
  latencyCtl.current = latency;
  $('latency').value = latency;
  $('latLabel').textContent = `${latency} ms`;
  broadcastCtl({ type: 'set_latency', latencyMs: latency });
  localPlayer?.setLatency(latency);
}

function setPeer(p, change) {
  if ('volume' in change) { p.volume = clampNum(change.volume, 0, LIMITS.volumeMax, p.volume); sendCtl(p, { type: 'set_volume', volume: p.volume }); }
  if ('muted' in change) { p.muted = !!change.muted; sendCtl(p, { type: 'set_mute', muted: p.muted }); }
  if ('delayMs' in change) { p.delayMs = clampNum(change.delayMs, LIMITS.delayMin, LIMITS.delayMax, p.delayMs); sendCtl(p, { type: 'set_delay', delayMs: p.delayMs }); }
  if ('name' in change) { p.name = cleanString(change.name, 40, p.name); sendCtl(p, { type: 'rename', name: p.name }); }
  remember(p);
  renderPeers();
}

// ------------------------------------------------------------------ periodic work

setInterval(() => {
  // Auto latency: the lowest that the slowest device can sustain.
  if (autoLatency && capture) {
    const transits = [];
    for (const p of peers.values()) {
      if (p.ready && p.stats && Date.now() - p.statsAt < 3000 && p.stats.synced) transits.push(p.stats.transitP98Ms);
    }
    const r = latencyCtl.update(transits, Date.now());
    if (r !== null && r !== latency) applyLatency(r);
  }
  upKbps = (bytesUp * 8) / 1000;
  bytesUp = 0;
  $('upPill').textContent = `${Math.round(upKbps)} kbps up`;
  if (capture) {
    $('captureStats').textContent = `sent ${framesSent} frames · ${encoder ? 'Opus ' + Number($('bitrate').value) / 1000 + ' kbps' : 'PCM 24 kHz mono'}${encoder?.errors ? ` · encoder errors ${encoder.errors}` : ''}`;
  }
  renderPeers();
}, 1000);
setInterval(() => { for (const p of peers.values()) if (p.state === 'connected') refreshKind(p); }, 3000);

(function meterLoop() {
  if (capture) {
    $('meterL').style.width = `${Math.min(100, lastPeak[0] * 100)}%`;
    $('meterR').style.width = `${Math.min(100, lastPeak[1] * 100)}%`;
    lastPeak = [lastPeak[0] * 0.9, lastPeak[1] * 0.9];
  }
  requestAnimationFrame(meterLoop);
})();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && capture) requestWakeLock();
});

async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed */ }
}

// ------------------------------------------------------------------ rendering

function renderStream() {
  $('streamDot').className = `dot ${capture ? 'ok' : ''}`;
  $('streamText').textContent = capture ? 'Live' : 'Not playing';
}

function peerStatus(p) {
  if (p.state === 'connecting') return ['warn', 'Connecting…'];
  if (p.state === 'unstable') return ['bad', 'Unstable'];
  if (!p.ready) return ['warn', 'Joining…'];
  const s = p.stats;
  if (!s || Date.now() - p.statsAt > 4000) return ['warn', 'No reports'];
  if (s.audioState && s.audioState !== 'running') return ['bad', 'Needs a tap'];
  if (!capture) return ['', 'Ready'];
  if (!s.synced) return ['warn', 'Syncing clock'];
  if (s.playing && s.bufferMs > 10) return ['ok', 'In sync'];
  return ['warn', 'Buffering'];
}

function renderPeers() {
  const list = [...peers.values()].sort((a, b) => a.createdAt - b.createdAt);
  $('peerCount').textContent = list.length;
  $('emptyPeers').classList.toggle('hidden', list.length > 0);
  const tbody = $('peerRows');
  for (const p of list) {
    if (!p.row) p.row = makeRow(p);
    if (p.row.parentNode !== tbody) tbody.appendChild(p.row);
    const el = p.els;
    el.name.textContent = p.name;
    el.sub.textContent = shortUa(p.ua);
    const [cls, text] = peerStatus(p);
    el.dot.className = `dot ${cls}`;
    el.st.textContent = text;
    const kindCls = p.kind.startsWith('direct (same') ? 'kind-lan' : p.kind.startsWith('direct') ? 'kind-net' : p.kind === 'relay' ? 'kind-relay' : '';
    el.link.innerHTML = '';
    const k = document.createElement('span');
    k.className = kindCls;
    k.textContent = p.kind === '–' ? '–' : p.kind.replace('direct ', '').replace(/[()]/g, '');
    el.link.appendChild(k);
    el.link.append(p.rttMs != null ? ` · ${Math.round(p.rttMs)} ms` : '');
    const s = p.stats;
    el.transit.textContent = s?.transitP98Ms != null ? `${Math.round(s.transitP98Ms)} ms` : '–';
    el.buf.textContent = s ? `${Math.round(s.bufferMs)} ms` : '–';
    el.codec.textContent = p.codec === 'opus' ? 'Opus' : p.codec === 'pcm' ? 'PCM' : '–';
    el.drops.textContent = s ? String(s.droppedFrames + p.localDrops) : '–';
    if (document.activeElement !== el.vol) el.vol.value = Math.round(p.volume * 100);
    el.mute.textContent = p.muted ? '🔇' : '🔊';
    el.mute.classList.toggle('on', p.muted);
    if (document.activeElement !== el.delay) el.delay.value = p.delayMs;
  }
}

function makeRow(p) {
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><div class="dname"><span class="nm" title="Double-click to rename"></span></div><div class="dsub"></div></td>
    <td><span class="status"><span class="dot"></span><span class="st"></span></span></td>
    <td class="mono link"></td>
    <td class="mono transit"></td>
    <td class="mono buf"></td>
    <td class="codec"></td>
    <td class="mono drops"></td>
    <td><div class="volcell"><input type="range" min="0" max="150" class="vol"><button class="small iconbtn mute" title="Mute / unmute">🔊</button></div></td>
    <td class="delaycell"><input type="number" min="${LIMITS.delayMin}" max="${LIMITS.delayMax}" step="5" class="delay" title="Extra delay for this device (ms)"></td>
    <td><div class="actions"><button class="small iconbtn resync" title="Resync">⟳</button><button class="small iconbtn danger kick" title="Remove this device">✕</button></div></td>`;
  const q = (s) => tr.querySelector(s);
  p.els = {
    name: q('.nm'), sub: q('.dsub'), dot: q('.dot'), st: q('.st'), link: q('.link'), transit: q('.transit'), buf: q('.buf'),
    codec: q('.codec'), drops: q('.drops'), vol: q('.vol'), mute: q('.mute'), delay: q('.delay'),
  };
  p.els.vol.addEventListener('change', () => setPeer(p, { volume: Number(p.els.vol.value) / 100 }));
  p.els.mute.addEventListener('click', () => setPeer(p, { muted: !p.muted }));
  p.els.delay.addEventListener('change', () => setPeer(p, { delayMs: Number(p.els.delay.value) }));
  p.els.name.addEventListener('dblclick', () => {
    const n = prompt('Device name', p.name);
    if (n) setPeer(p, { name: n });
  });
  q('.resync').addEventListener('click', () => sendCtl(p, { type: 'resync' }));
  q('.kick').addEventListener('click', () => {
    if (!confirm(`Remove ${p.name}? It cannot rejoin until you reload this page.`)) return;
    kicked.add(p.deviceId);
    sendCtl(p, { type: 'kick' });
    setTimeout(() => removePeer(p, 'kicked'), 200);
  });
  return tr;
}

function shortUa(ua = '') {
  if (/iPhone|iPad/.test(ua)) return 'iOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return '';
}

function addNoteLater(text) { setTimeout(() => addNote(text), 0); }

function addNote(text) {
  notes.unshift({ text, at: Date.now() });
  notes.length = Math.min(notes.length, 4);
  const box = $('peerNotes');
  box.innerHTML = '';
  for (const n of notes) {
    const d = document.createElement('div');
    d.className = 'notice warn';
    d.textContent = n.text;
    box.appendChild(d);
  }
}

function showError(text) {
  $('captureError').textContent = text;
  $('captureError').classList.remove('hidden');
}
function hideError() { $('captureError').classList.add('hidden'); }

// ------------------------------------------------------------------ boot

if (!window.isSecureContext) {
  showError('Open this page over https:// (for example from GitHub Pages) or http://localhost.');
} else {
  opusEncodeSupported().then((ok) => { encoderOk = ok; });
  startSignal();
}
window.addEventListener('beforeunload', () => { broadcastCtl({ type: 'host_leaving' }); signal?.close(); });

// For automated end-to-end tests.
window.__wave = { peers, get latency() { return latency; }, get framesSent() { return framesSent; }, start, stop, setSource: (s) => document.querySelector(`.seg button[data-src="${s}"]`).click() };
