// WaveSession runs in a background isolate: WebSocket, hello/welcome, clock
// sync, frame validation, and feeding the native engine. The UI isolate only
// exchanges small maps with it through ports, so heavy traffic (50 frames/s)
// never touches the UI thread.

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:math';
import 'dart:typed_data';
import 'dart:ui' show RootIsolateToken;

import 'package:flutter/services.dart';

import 'audio_engine.dart';
import 'clock.dart';
import 'protocol.dart';

class SessionArgs {
  final String wsUrl;
  final String deviceId;
  final String name;
  final String pin;
  final String platform;
  final SendPort toUi;
  final RootIsolateToken token;
  SessionArgs({required this.wsUrl, required this.deviceId, required this.name, required this.pin, required this.platform, required this.toUi, required this.token});
}

/// Isolate entry point.
Future<void> sessionMain(SessionArgs args) async {
  BackgroundIsolateBinaryMessenger.ensureInitialized(args.token);
  final session = _Session(args, NativeAudioEngine());
  await session.run();
}

const _fatalCodes = {4001, 4003, 4004, 4005, 4006};

class _Session {
  final SessionArgs a;
  final AudioEngine engine;
  final ReceivePort inbox = ReceivePort();
  final ClockEstimator clock = ClockEstimator();
  WebSocket? ws;
  bool stopped = false;
  int attempt = 0;
  int pingId = 0;
  final Map<int, double> pending = {};
  Timer? pingTimer;
  Timer? statsTimer;
  Timer? watchdog;
  double lastRx = 0;
  int rxBytes = 0;
  int lastRxBytes = 0;
  double lastRxAt = localNowMs();
  double targetLatencyMs = 400;
  double delayMs = 0;
  int? tier;
  String streamState = 'connecting';
  String name;
  int badFrames = 0;
  final List<double> taps = [];

  _Session(this.a, this.engine) : name = a.name;

  void emit(Map<String, Object?> m) => a.toUi.send(m);

  Future<void> run() async {
    emit({'ev': 'port', 'port': inbox.sendPort});
    inbox.listen(_onCommand);
    await engine.start();
    await _connect();
  }

  // ------------------------------------------------------------------ connection

  Future<void> _connect() async {
    if (stopped) return;
    emit({'ev': 'state', 'state': attempt == 0 ? 'connecting' : 'reconnecting', 'attempt': attempt});
    try {
      final socket = await WebSocket.connect(a.wsUrl, headers: {'User-Agent': 'WaveMusicApp/${a.platform}'})
          .timeout(const Duration(seconds: 6));
      socket.pingInterval = null;
      ws = socket;
      attempt = 0;
      clock.reset();
      pending.clear();
      lastRx = localNowMs();
      _sendJson({
        'type': 'hello',
        'role': 'client',
        'name': name,
        'deviceId': a.deviceId,
        'pin': a.pin,
        'ua': 'WaveMusicApp/${a.platform}',
        'capabilities': {'native': true, 'platform': '${a.platform}-app', 'opus': false},
      });
      _schedulePing(0);
      statsTimer?.cancel();
      statsTimer = Timer.periodic(const Duration(seconds: 1), (_) => _sendStats());
      watchdog?.cancel();
      watchdog = Timer.periodic(const Duration(seconds: 1), (_) {
        if (localNowMs() - lastRx > 6000) socket.close(4100, 'watchdog');
      });
      socket.listen(_onData, onDone: () => _onClosed(socket.closeCode, socket.closeReason), onError: (_) {}, cancelOnError: false);
    } catch (e) {
      _scheduleReconnect(e.toString());
    }
  }

  void _onClosed(int? code, String? reason) {
    pingTimer?.cancel();
    statsTimer?.cancel();
    watchdog?.cancel();
    ws = null;
    if (stopped) return;
    if (code != null && _fatalCodes.contains(code)) {
      stopped = true;
      emit({'ev': 'fatal', 'code': code, 'reason': reason ?? ''});
      engine.stop();
      return;
    }
    _scheduleReconnect(reason ?? 'closed');
  }

  void _scheduleReconnect(String why) {
    if (stopped) return;
    attempt++;
    final base = min(10000, 500 * pow(2, min(attempt - 1, 5)).toInt());
    final delay = (base * (0.7 + Random().nextDouble() * 0.6)).round();
    emit({'ev': 'state', 'state': 'reconnecting', 'attempt': attempt, 'reason': why});
    Timer(Duration(milliseconds: delay), _connect);
  }

  void _sendJson(Map<String, Object?> m) {
    final s = ws;
    if (s != null && s.readyState == WebSocket.open) s.add(jsonEncode(m));
  }

  void _schedulePing(int rounds) {
    pingTimer?.cancel();
    pingTimer = Timer(Duration(milliseconds: nextPingDelayMs(rounds)), () {
      final id = ++pingId;
      final t0 = localNowMs();
      pending[id] = t0;
      if (pending.length > 20) pending.remove(pending.keys.first);
      _sendJson({'type': 'clock_ping', 'id': id, 't0': t0});
      _schedulePing(clock.count);
    });
  }

  // ------------------------------------------------------------------ incoming

  void _onData(dynamic data) {
    lastRx = localNowMs();
    if (data is Uint8List || data is List<int>) {
      final bytes = data is Uint8List ? data : Uint8List.fromList(data as List<int>);
      rxBytes += bytes.length;
      try {
        final h = parseHeader(bytes);
        if (tier != h.tier) {
          tier = h.tier;
          emit({'ev': 'tier', 'tier': h.tier});
        }
        engine.enqueue(bytes);
      } catch (_) {
        badFrames++;
      }
      return;
    }
    if (data is! String || data.length > 8192) return;
    rxBytes += data.length;
    Map<String, dynamic> m;
    try {
      m = jsonDecode(data) as Map<String, dynamic>;
    } catch (_) {
      return;
    }
    _onControl(m);
  }

  void _onControl(Map<String, dynamic> m) {
    switch (m['type']) {
      case 'clock_pong':
        final t3 = localNowMs();
        final id = (m['id'] as num?)?.toInt();
        final t0 = pending.remove(id);
        if (t0 == null || t0 != (m['t0'] as num).toDouble()) return;
        final wasSynced = clock.synced;
        clock.addSample(t0, (m['t1'] as num).toDouble(), (m['t2'] as num).toDouble(), t3);
        if (clock.synced) {
          engine.setClockOffset(clock.offset);
          if (!wasSynced) emit({'ev': 'synced'});
        }
        break;
      case 'welcome':
        name = m['name'] as String? ?? name;
        targetLatencyMs = (m['targetLatencyMs'] as num).toDouble();
        delayMs = (m['delayMs'] as num?)?.toDouble() ?? 0;
        tier = (m['tier'] as num?)?.toInt();
        streamState = m['streamState'] as String? ?? 'live';
        engine.setLatency(targetLatencyMs);
        engine.setDelay(delayMs);
        engine.setVolume((m['volume'] as num?)?.toDouble() ?? 1);
        engine.setMuted(m['muted'] == true);
        emit({'ev': 'welcome', ...m});
        break;
      case 'set_volume':
        engine.setVolume((m['volume'] as num).toDouble());
        emit({'ev': 'volume', 'volume': m['volume']});
        break;
      case 'set_mute':
        engine.setMuted(m['muted'] == true);
        emit({'ev': 'muted', 'muted': m['muted'] == true});
        break;
      case 'set_delay':
        delayMs = (m['delayMs'] as num).toDouble();
        engine.setDelay(delayMs);
        emit({'ev': 'delay', 'delayMs': delayMs});
        break;
      case 'set_latency':
        targetLatencyMs = (m['latencyMs'] as num).toDouble();
        engine.setLatency(targetLatencyMs);
        emit({'ev': 'latency', 'latencyMs': targetLatencyMs});
        break;
      case 'set_tier':
        tier = (m['tier'] as num).toInt();
        emit({'ev': 'tier', 'tier': tier});
        break;
      case 'stream_state':
        streamState = m['state'] as String? ?? streamState;
        if (m['targetLatencyMs'] is num) {
          targetLatencyMs = (m['targetLatencyMs'] as num).toDouble();
          engine.setLatency(targetLatencyMs);
        }
        emit({'ev': 'stream', 'state': streamState});
        break;
      case 'resync':
        engine.resync();
        break;
      case 'rename':
        name = m['name'] as String? ?? name;
        emit({'ev': 'rename', 'name': name});
        break;
      case 'calibration':
        emit({'ev': 'calibration', 'on': m['on'] == true});
        break;
      case 'kick':
      case 'room_full':
      case 'error':
        emit({'ev': 'notice', 'type': m['type'], 'message': m['message'] ?? m['reason'] ?? ''});
        break;
    }
  }

  Future<void> _sendStats() async {
    final s = await engine.getStats();
    final now = localNowMs();
    final kbps = ((rxBytes - lastRxBytes) * 8) / max(1.0, now - lastRxAt);
    lastRxBytes = rxBytes;
    lastRxAt = now;
    final stats = {
      'type': 'stats',
      'deviceId': a.deviceId,
      'bufferMs': s.bufferMs.round(),
      'droppedFrames': s.droppedFrames,
      'underruns': s.underruns,
      'rttMs': clock.rtt,
      'offsetMs': clock.offset,
      'jitterMs': clock.jitter,
      'outputLatencyMs': s.outputLatencyMs.round(),
      'rxKbps': kbps.round(),
      'tier': tier,
      'framesReceived': s.framesReceived,
      'syncErrorMs': s.syncErrorMs,
      'playing': s.playing,
      'state': streamState,
    };
    _sendJson(stats);
    emit({'ev': 'stats', ...stats, 'synced': clock.synced, 'rate': s.rate, 'targetLatencyMs': targetLatencyMs, 'delayMs': delayMs, 'badFrames': badFrames});
  }

  // ------------------------------------------------------------------ commands from UI

  void _onCommand(dynamic msg) {
    if (msg is! Map) return;
    switch (msg['cmd']) {
      case 'volume':
        final v = (msg['v'] as num).toDouble();
        engine.setVolume(v);
        _sendJson({'type': 'set_volume', 'volume': v});
        break;
      case 'mute':
        engine.setMuted(msg['v'] == true);
        _sendJson({'type': 'set_mute', 'muted': msg['v'] == true});
        break;
      case 'delay':
        delayMs = (msg['v'] as num).toDouble().clamp(-500, 500);
        engine.setDelay(delayMs);
        _sendJson({'type': 'set_delay', 'delayMs': delayMs});
        break;
      case 'rename':
        name = msg['v'] as String;
        _sendJson({'type': 'rename', 'name': name});
        break;
      case 'resync':
        engine.resync();
        break;
      case 'tap':
        _calibrationTap();
        break;
      case 'leave':
        _leave();
        break;
    }
  }

  Future<void> _leave() async {
    stopped = true;
    _sendJson({'type': 'bye'});
    pingTimer?.cancel();
    statsTimer?.cancel();
    watchdog?.cancel();
    await ws?.close(1000, 'leave');
    await engine.stop();
    emit({'ev': 'left'});
    inbox.close();
    Isolate.current.kill(priority: Isolate.beforeNextEvent);
  }

  /// Clicks are captured at server times k*1000 ms; they should be heard at
  /// k*1000 + latency + delay. The median tap error over 8 taps corrects delay.
  void _calibrationTap() {
    if (!clock.synced) return;
    final serverTap = clock.toServer(localNowMs());
    final shift = targetLatencyMs + delayMs;
    final k = ((serverTap - shift) / 1000).round();
    taps.add(serverTap - (k * 1000 + shift));
    if (taps.length < 8) {
      emit({'ev': 'calib', 'taps': taps.length});
      return;
    }
    final s = [...taps]..sort();
    final med = (s[3] + s[4]) / 2;
    taps.clear();
    delayMs = (delayMs - med).roundToDouble().clamp(-500, 500);
    engine.setDelay(delayMs);
    _sendJson({'type': 'set_delay', 'delayMs': delayMs});
    emit({'ev': 'calib', 'taps': 8, 'done': true, 'errorMs': med, 'delayMs': delayMs});
  }
}
