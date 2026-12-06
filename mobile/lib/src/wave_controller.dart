// UI-side state for Wave Mobile. Spawns the session isolate, mirrors its
// events into fields the screens render, and forwards user actions.

import 'dart:async';
import 'dart:io';
import 'dart:isolate';
import 'dart:math';
import 'dart:ui' show RootIsolateToken;

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'audio_engine.dart';
import 'session.dart';

class ServerTarget {
  final String host;
  final int port;
  final String label;
  final bool pinRequired;
  const ServerTarget(this.host, this.port, {this.label = '', this.pinRequired = false});

  String get wsUrl => 'ws://$host:$port/ws';
  String get display => label.isNotEmpty ? label : '$host:$port';

  /// Accepts "192.168.1.5", "192.168.1.5:3000" or a full join URL from the QR code.
  static ServerTarget? parse(String input) {
    var s = input.trim();
    if (s.isEmpty) return null;
    if (!s.contains('://')) s = 'http://$s';
    final u = Uri.tryParse(s);
    if (u == null || u.host.isEmpty) return null;
    if (u.scheme == 'https') {
      // Native app talks plain ws:// to the HTTP port (default 3000).
      return ServerTarget(u.host, 3000);
    }
    return ServerTarget(u.host, u.hasPort ? u.port : 3000);
  }
}

class WaveController extends ChangeNotifier {
  SharedPreferences? _prefs;
  String deviceId = '';
  String name = '';
  String pin = '';
  ServerTarget? lastServer;

  // live state
  bool joined = false;
  String connState = 'idle';
  String streamState = '–';
  bool synced = false;
  int? tier;
  double volume = 1;
  bool muted = false;
  double delayMs = 0;
  double targetLatencyMs = 400;
  double bufferMs = 0;
  double rttMs = 0;
  double syncErrorMs = 0;
  double outputLatencyMs = 0;
  int dropped = 0;
  int underruns = 0;
  int rxKbps = 0;
  bool calibrationOn = false;
  int calibTaps = 0;
  String? calibResult;
  String? error;
  bool showStats = false;

  Isolate? _isolate;
  SendPort? _toSession;
  ReceivePort? _fromSession;
  StreamSubscription<dynamic>? _platformSub;

  Future<void> init() async {
    _prefs = await SharedPreferences.getInstance();
    deviceId = _prefs!.getString('deviceId') ?? _newId();
    await _prefs!.setString('deviceId', deviceId);
    name = _prefs!.getString('name') ?? await PlatformServices.deviceModel();
    pin = _prefs!.getString('pin') ?? '';
    showStats = _prefs!.getBool('showStats') ?? false;
    final ls = _prefs!.getString('lastServer');
    if (ls != null) lastServer = ServerTarget.parse(ls);
    _platformSub = PlatformServices.events.listen(_onPlatformEvent, onError: (_) {});
    notifyListeners();
  }

  String _newId() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    final r = Random.secure();
    return List.generate(16, (_) => chars[r.nextInt(chars.length)]).join();
  }

  Future<void> setName(String n) async {
    name = n.trim().isEmpty ? name : n.trim().substring(0, min(40, n.trim().length));
    await _prefs?.setString('name', name);
    _toSession?.send({'cmd': 'rename', 'v': name});
    notifyListeners();
  }

  Future<void> setPin(String p) async {
    pin = p.trim();
    await _prefs?.setString('pin', pin);
  }

  Future<void> setShowStats(bool v) async {
    showStats = v;
    await _prefs?.setBool('showStats', v);
    notifyListeners();
  }

  // ------------------------------------------------------------------ join / leave

  Future<void> join(ServerTarget target) async {
    if (joined) await leave();
    error = null;
    lastServer = target;
    await _prefs?.setString('lastServer', '${target.host}:${target.port}');
    final token = RootIsolateToken.instance!;
    _fromSession = ReceivePort();
    _fromSession!.listen(_onSessionEvent);
    joined = true;
    connState = 'connecting';
    notifyListeners();
    await PlatformServices.startBackground('Wave Music', 'Connecting to ${target.display}…');
    _isolate = await Isolate.spawn(
      sessionMain,
      SessionArgs(
        wsUrl: target.wsUrl,
        deviceId: deviceId,
        name: name,
        pin: pin,
        platform: Platform.isIOS ? 'ios' : 'android',
        toUi: _fromSession!.sendPort,
        token: token,
      ),
      debugName: 'wave-session',
    );
  }

  Future<void> leave({String? reason}) async {
    _toSession?.send({'cmd': 'leave'});
    await Future<void>.delayed(const Duration(milliseconds: 300));
    _isolate?.kill(priority: Isolate.beforeNextEvent);
    _isolate = null;
    _toSession = null;
    _fromSession?.close();
    _fromSession = null;
    joined = false;
    connState = 'idle';
    calibrationOn = false;
    if (reason != null) error = reason;
    await PlatformServices.stopBackground();
    notifyListeners();
  }

  void setVolume(double v) {
    volume = v;
    _toSession?.send({'cmd': 'volume', 'v': v});
    notifyListeners();
  }

  void toggleMute() {
    muted = !muted;
    _toSession?.send({'cmd': 'mute', 'v': muted});
    PlatformServices.updateNotification(_statusLine(), muted);
    notifyListeners();
  }

  void setDelay(double ms) {
    delayMs = ms;
    _toSession?.send({'cmd': 'delay', 'v': ms});
    notifyListeners();
  }

  void resync() => _toSession?.send({'cmd': 'resync'});

  void calibrationTap() => _toSession?.send({'cmd': 'tap'});

  // ------------------------------------------------------------------ events

  void _onSessionEvent(dynamic m) {
    if (m is! Map) return;
    switch (m['ev']) {
      case 'port':
        _toSession = m['port'] as SendPort;
        break;
      case 'state':
        connState = m['state'] as String;
        break;
      case 'synced':
        synced = true;
        break;
      case 'welcome':
        connState = 'open';
        name = m['name'] as String? ?? name;
        volume = (m['volume'] as num?)?.toDouble() ?? volume;
        muted = m['muted'] == true;
        delayMs = (m['delayMs'] as num?)?.toDouble() ?? 0;
        targetLatencyMs = (m['targetLatencyMs'] as num?)?.toDouble() ?? 400;
        tier = (m['tier'] as num?)?.toInt();
        streamState = m['streamState'] as String? ?? '–';
        calibrationOn = m['calibration'] == true;
        _prefs?.setString('name', name);
        break;
      case 'volume':
        volume = (m['volume'] as num).toDouble();
        break;
      case 'muted':
        muted = m['muted'] == true;
        break;
      case 'delay':
        delayMs = (m['delayMs'] as num).toDouble();
        break;
      case 'latency':
        targetLatencyMs = (m['latencyMs'] as num).toDouble();
        break;
      case 'tier':
        tier = (m['tier'] as num?)?.toInt();
        break;
      case 'stream':
        streamState = m['state'] as String;
        break;
      case 'rename':
        name = m['name'] as String;
        break;
      case 'calibration':
        calibrationOn = m['on'] == true;
        calibTaps = 0;
        calibResult = null;
        break;
      case 'calib':
        calibTaps = (m['taps'] as num).toInt();
        if (m['done'] == true) {
          delayMs = (m['delayMs'] as num).toDouble();
          final e = (m['errorMs'] as num).toDouble();
          calibResult = 'Delay set to ${delayMs.round()} ms (heard ${e > 0 ? 'late' : 'early'} by ${e.abs().round()} ms)';
          calibTaps = 0;
        }
        break;
      case 'stats':
        bufferMs = (m['bufferMs'] as num).toDouble();
        rttMs = (m['rttMs'] as num).toDouble();
        syncErrorMs = (m['syncErrorMs'] as num).toDouble();
        outputLatencyMs = (m['outputLatencyMs'] as num).toDouble();
        dropped = (m['droppedFrames'] as num).toInt();
        underruns = (m['underruns'] as num).toInt();
        rxKbps = (m['rxKbps'] as num).toInt();
        synced = m['synced'] == true;
        PlatformServices.updateNotification(_statusLine(), muted);
        break;
      case 'notice':
        error = (m['message'] as String?)?.isNotEmpty == true ? m['message'] as String : m['type'] as String;
        break;
      case 'fatal':
        final code = m['code'] as int;
        final text = switch (code) {
          4001 => 'Room is full. Ask the host to remove a device.',
          4003 => 'The host removed this device.',
          4004 => 'Wrong room PIN.',
          4005 => 'Too many wrong PINs. Wait a minute.',
          _ => 'Disconnected: ${m['reason']}',
        };
        leave(reason: text);
        return;
      case 'left':
        break;
    }
    notifyListeners();
  }

  void _onPlatformEvent(dynamic e) {
    if (e is! Map) return;
    switch (e['event']) {
      case 'leave':
        leave(reason: 'Stopped from the notification.');
        break;
      case 'toggleMute':
        toggleMute();
        break;
      case 'focusLost':
        if (!muted) toggleMute();
        error = 'Another app took the audio. Tap unmute to continue.';
        notifyListeners();
        break;
      case 'routeChanged':
        resync();
        break;
    }
  }

  String get statusText {
    if (!joined) return 'Not connected';
    if (connState == 'reconnecting') return 'Reconnecting…';
    if (connState != 'open') return 'Connecting…';
    if (streamState == 'waiting_host') return 'Waiting for host…';
    if (streamState == 'paused' || streamState == 'stopped') return 'Host paused the music';
    if (streamState == 'server_stopping') return 'Host server stopped';
    if (!synced) return 'Syncing clock…';
    if (bufferMs > targetLatencyMs * 0.5) return 'In sync';
    return 'Buffering…';
  }

  String _statusLine() => '$statusText · ${muted ? 'muted' : '${(volume * 100).round()}%'}';

  @override
  void dispose() {
    _platformSub?.cancel();
    super.dispose();
  }
}
