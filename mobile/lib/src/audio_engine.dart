// AudioEngine: the Dart face of the native players
// (Android: Kotlin + C++ Oboe, iOS: Swift + AVAudioEngine).
//
// Frames go over a BasicMessageChannel with the binary codec, handled on a
// native background task queue, so neither parsing nor PCM conversion runs on
// the UI thread. All calls are safe from a background isolate once
// BackgroundIsolateBinaryMessenger.ensureInitialized() has run there.

import 'dart:typed_data';
import 'package:flutter/services.dart';

class EngineStats {
  final double bufferMs;
  final int droppedFrames;
  final int underruns;
  final double outputLatencyMs;
  final double syncErrorMs;
  final double rate;
  final int framesReceived;
  final bool playing;
  const EngineStats({
    this.bufferMs = 0,
    this.droppedFrames = 0,
    this.underruns = 0,
    this.outputLatencyMs = 0,
    this.syncErrorMs = 0,
    this.rate = 1,
    this.framesReceived = 0,
    this.playing = false,
  });

  factory EngineStats.fromMap(Map<dynamic, dynamic> m) => EngineStats(
        bufferMs: (m['bufferMs'] as num?)?.toDouble() ?? 0,
        droppedFrames: (m['droppedFrames'] as num?)?.toInt() ?? 0,
        underruns: (m['underruns'] as num?)?.toInt() ?? 0,
        outputLatencyMs: (m['outputLatencyMs'] as num?)?.toDouble() ?? 0,
        syncErrorMs: (m['syncErrorMs'] as num?)?.toDouble() ?? 0,
        rate: (m['rate'] as num?)?.toDouble() ?? 1,
        framesReceived: (m['framesReceived'] as num?)?.toInt() ?? 0,
        playing: m['playing'] == true,
      );
}

abstract class AudioEngine {
  Future<void> start();
  Future<void> stop();
  void enqueue(Uint8List frame);
  Future<void> setVolume(double v);
  Future<void> setMuted(bool m);
  Future<void> setDelay(double ms);
  Future<void> setLatency(double ms);
  Future<void> setClockOffset(double serverMinusLocalMs);
  Future<void> resync();
  Future<double> getOutputLatencyMs();
  Future<EngineStats> getStats();
}

class NativeAudioEngine implements AudioEngine {
  static const _method = MethodChannel('wave/audio');
  static const _frames = BasicMessageChannel<ByteData?>('wave/frames', BinaryCodec());

  @override
  Future<void> start() => _method.invokeMethod('start');

  @override
  Future<void> stop() => _method.invokeMethod('stop');

  @override
  void enqueue(Uint8List frame) {
    // Fire and forget: the reply is empty and ordering is preserved per channel.
    _frames.send(ByteData.sublistView(frame));
  }

  @override
  Future<void> setVolume(double v) => _method.invokeMethod('setVolume', v);

  @override
  Future<void> setMuted(bool m) => _method.invokeMethod('setMuted', m);

  @override
  Future<void> setDelay(double ms) => _method.invokeMethod('setDelay', ms);

  @override
  Future<void> setLatency(double ms) => _method.invokeMethod('setLatency', ms);

  @override
  Future<void> setClockOffset(double serverMinusLocalMs) => _method.invokeMethod('setClockOffset', serverMinusLocalMs);

  @override
  Future<void> resync() => _method.invokeMethod('resync');

  @override
  Future<double> getOutputLatencyMs() async => ((await _method.invokeMethod<num>('getOutputLatencyMs')) ?? 0).toDouble();

  @override
  Future<EngineStats> getStats() async {
    final m = await _method.invokeMethod<Map<dynamic, dynamic>>('getStats');
    return m == null ? const EngineStats() : EngineStats.fromMap(m);
  }
}

/// Platform services that belong to the UI isolate (service, permissions, discovery locks).
class PlatformServices {
  static const _method = MethodChannel('wave/platform');
  static const _events = EventChannel('wave/events');

  static Stream<dynamic> get events => _events.receiveBroadcastStream();

  static Future<void> startBackground(String title, String text) =>
      _method.invokeMethod('startBackground', {'title': title, 'text': text}).catchError((_) {});
  static Future<void> updateNotification(String text, bool muted) =>
      _method.invokeMethod('updateNotification', {'text': text, 'muted': muted}).catchError((_) {});
  static Future<void> stopBackground() => _method.invokeMethod('stopBackground').catchError((_) {});
  static Future<void> requestBatteryExemption() => _method.invokeMethod('requestBatteryExemption').catchError((_) {});
  static Future<bool> isBatteryExempt() async => (await _method.invokeMethod<bool>('isBatteryExempt').catchError((_) => true)) ?? true;
  static Future<void> acquireMulticast() => _method.invokeMethod('acquireMulticast').catchError((_) {});
  static Future<void> releaseMulticast() => _method.invokeMethod('releaseMulticast').catchError((_) {});
  static Future<String> deviceModel() async => (await _method.invokeMethod<String>('deviceModel').catchError((_) => 'Phone')) ?? 'Phone';
}
