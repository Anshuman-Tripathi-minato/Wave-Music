// NTP-style clock-offset estimator (Dart port of web/shared/clock.js).
// Local clock = wall clock in ms (DateTime.now), the same clock the native
// engines read (CLOCK_REALTIME / Date()), so the offset can be handed over.

import 'dart:math';

double localNowMs() => DateTime.now().microsecondsSinceEpoch / 1000.0;

class _Sample {
  final double offset;
  final double rtt;
  _Sample(this.offset, this.rtt);
}

class ClockEstimator {
  final int window;
  final int initialRounds;
  final double alpha;
  final double jumpMs;
  final List<_Sample> _samples = [];
  double offset = 0;
  double rtt = 0;
  double jitter = 0;
  int count = 0;
  bool synced = false;
  int _jumpVotes = 0;

  ClockEstimator({this.window = 24, this.initialRounds = 8, this.alpha = 0.15, this.jumpMs = 60});

  void reset() {
    _samples.clear();
    offset = 0;
    rtt = 0;
    jitter = 0;
    count = 0;
    synced = false;
    _jumpVotes = 0;
  }

  bool addSample(double t0, double t1, double t2, double t3) {
    final r = (t3 - t0) - (t2 - t1);
    if (!r.isFinite || r < 0 || r > 5000 || t2 < t1) return false;
    final o = ((t1 - t0) + (t2 - t3)) / 2;
    _samples.add(_Sample(o, r));
    if (_samples.length > window) _samples.removeAt(0);
    count++;
    final est = _estimate();
    if (!synced) {
      offset = est.$1;
      if (count >= initialRounds) synced = true;
    } else if ((o - offset).abs() > jumpMs) {
      _jumpVotes++;
      if (_jumpVotes >= 3) {
        final keep = _samples.sublist(_samples.length - 3);
        _samples
          ..clear()
          ..addAll(keep);
        offset = _estimate().$1;
        _jumpVotes = 0;
      }
    } else {
      _jumpVotes = 0;
      offset += alpha * (est.$1 - offset);
    }
    rtt = est.$2;
    jitter = est.$3;
    return true;
  }

  (double, double, double) _estimate() {
    final n = _samples.length;
    if (n == 0) return (0, 0, 0);
    final byRtt = [..._samples]..sort((a, b) => a.rtt.compareTo(b.rtt));
    final k = max(1, min(n, max(3, (n / 3).ceil())));
    final best = byRtt.take(k).map((s) => s.offset).toList()..sort();
    final rtts = _samples.map((s) => s.rtt).toList()..sort();
    final mean = rtts.reduce((a, b) => a + b) / n;
    final varr = rtts.fold<double>(0, (a, b) => a + (b - mean) * (b - mean)) / n;
    return (_median(best), _median(rtts), sqrt(varr));
  }

  static double _median(List<double> sorted) {
    final n = sorted.length;
    if (n == 0) return 0;
    final m = n ~/ 2;
    return n.isOdd ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
  }

  double toServer(double localMs) => localMs + offset;
}

final _rand = Random();

/// 8 quick rounds, then every 3-5 s with a random phase.
int nextPingDelayMs(int roundsDone, [int initialRounds = 8]) {
  if (roundsDone < initialRounds) return 40 + _rand.nextInt(30);
  return 3000 + _rand.nextInt(2000);
}
