// Wave wire protocol (Dart port of web/shared/protocol.js).
// Binary frame, little-endian, 20-byte header:
// [u8 type][u8 tier][u32 seq][f64 hostCaptureTimeMs][u16 channels][u32 sampleRate][payload]

import 'dart:typed_data';

const int headerBytes = 20;
const int frameTypePcm16 = 1;
const int frameTypeOpus = 2;
const int maxFrameSamples = 4800;
const Set<int> allowedRates = {16000, 22050, 24000, 32000, 44100, 48000};

class TierInfo {
  final int id;
  final String name;
  final String label;
  const TierInfo(this.id, this.name, this.label);
}

const List<TierInfo> tiers = [
  TierInfo(0, 'A', '48 kHz stereo'),
  TierInfo(1, 'B', '48 kHz mono'),
  TierInfo(2, 'C', '24 kHz mono'),
];

String tierName(int? id) => (id != null && id >= 0 && id < tiers.length) ? tiers[id].name : '–';

class FrameHeader {
  final int type;
  final int tier;
  final int seq;
  final double captureTimeMs;
  final int channels;
  final int sampleRate;
  final int samplesPerChannel;
  const FrameHeader(this.type, this.tier, this.seq, this.captureTimeMs, this.channels, this.sampleRate, this.samplesPerChannel);
}

class FrameError implements Exception {
  final String message;
  FrameError(this.message);
  @override
  String toString() => 'FrameError: $message';
}

/// Validate a frame header (the native engine parses the payload).
FrameHeader parseHeader(Uint8List data) {
  if (data.lengthInBytes < headerBytes) throw FrameError('short');
  final bd = ByteData.sublistView(data, 0, headerBytes);
  final type = bd.getUint8(0);
  final tier = bd.getUint8(1);
  final seq = bd.getUint32(2, Endian.little);
  final t = bd.getFloat64(6, Endian.little);
  final ch = bd.getUint16(14, Endian.little);
  final rate = bd.getUint32(16, Endian.little);
  if (type != frameTypePcm16 && type != frameTypeOpus) throw FrameError('type');
  if (tier > 2) throw FrameError('tier');
  if (!t.isFinite || t < 0) throw FrameError('time');
  if (ch < 1 || ch > 2) throw FrameError('channels');
  if (!allowedRates.contains(rate)) throw FrameError('rate');
  final payload = data.lengthInBytes - headerBytes;
  if (type != frameTypePcm16) throw FrameError('opus not produced by this server version');
  if (payload == 0 || payload % (2 * ch) != 0) throw FrameError('payload');
  final n = payload ~/ (2 * ch);
  if (n > maxFrameSamples) throw FrameError('too long');
  return FrameHeader(type, tier, seq, t, ch, rate, n);
}
