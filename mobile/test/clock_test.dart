import 'dart:math';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:wave_music/src/clock.dart';
import 'package:wave_music/src/protocol.dart';
import 'package:wave_music/src/wave_controller.dart';

void main() {
  test('clock estimator converges under jitter', () {
    final r = Random(7);
    final est = ClockEstimator();
    const trueOffset = 123456.0;
    for (var i = 0; i < 60; i++) {
      final t0 = i * 4000.0;
      final up = 3 + r.nextDouble() * (r.nextDouble() < 0.2 ? 40 : 4);
      final down = 3 + r.nextDouble() * 4;
      final t1 = t0 + up + trueOffset;
      final t2 = t1 + 0.05;
      final t3 = t2 - trueOffset + down;
      est.addSample(t0, t1, t2, t3);
    }
    expect(est.synced, isTrue);
    expect((est.offset - trueOffset).abs(), lessThan(5));
  });

  test('frame header parses and rejects garbage', () {
    final b = Uint8List(20 + 960 * 4);
    final bd = ByteData.sublistView(b);
    bd.setUint8(0, 1);
    bd.setUint8(1, 0);
    bd.setUint32(2, 42, Endian.little);
    bd.setFloat64(6, 1.7e12, Endian.little);
    bd.setUint16(14, 2, Endian.little);
    bd.setUint32(16, 48000, Endian.little);
    final h = parseHeader(b);
    expect(h.seq, 42);
    expect(h.samplesPerChannel, 960);
    expect(() => parseHeader(Uint8List(5)), throwsA(isA<FrameError>()));
    bd.setUint16(14, 7, Endian.little);
    expect(() => parseHeader(b), throwsA(isA<FrameError>()));
  });

  test('server target parsing', () {
    expect(ServerTarget.parse('192.168.1.5')!.wsUrl, 'ws://192.168.1.5:3000/ws');
    expect(ServerTarget.parse('http://10.0.0.2:3100/')!.wsUrl, 'ws://10.0.0.2:3100/ws');
    expect(ServerTarget.parse('https://10.0.0.2:3443/')!.port, 3000);
    expect(ServerTarget.parse(''), isNull);
  });
}
