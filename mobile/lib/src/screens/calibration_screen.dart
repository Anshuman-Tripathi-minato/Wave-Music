// Calibration: tap along with the host's click track (one click per second).

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../theme.dart';

class CalibrationScreen extends StatelessWidget {
  const CalibrationScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final c = WaveScope.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('Calibration')),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                c.calibrationOn
                    ? 'The host is playing a click every second. Tap the big button exactly when you hear each click. After 8 taps Wave adjusts this phone\'s delay.'
                    : 'Ask the host to press “Start click track” in the dashboard, then come back here.',
                style: const TextStyle(fontSize: 15, height: 1.4),
              ),
              const SizedBox(height: 24),
              Expanded(
                child: Listener(
                  // pointer-down (not tap-up) gives the most precise timing
                  onPointerDown: c.calibrationOn
                      ? (_) {
                          HapticFeedback.selectionClick();
                          c.calibrationTap();
                        }
                      : null,
                  child: Container(
                    decoration: BoxDecoration(
                      gradient: c.calibrationOn ? WaveColors.gradient : null,
                      color: c.calibrationOn ? null : WaveColors.card,
                      borderRadius: BorderRadius.circular(28),
                    ),
                    alignment: Alignment.center,
                    child: Text(
                      c.calibrationOn ? 'TAP\n${c.calibTaps} / 8' : 'Waiting for clicks…',
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w800, color: Colors.white),
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 16),
              if (c.calibResult != null) Text(c.calibResult!, textAlign: TextAlign.center, style: const TextStyle(color: WaveColors.ok)),
              const SizedBox(height: 16),
              Text('Manual delay: ${c.delayMs.round()} ms', textAlign: TextAlign.center),
              Slider(value: c.delayMs.clamp(-500, 500), min: -500, max: 500, divisions: 200, onChanged: c.setDelay),
              const Text('Positive = play later. Use it to line this phone up with a speaker across the room.',
                  textAlign: TextAlign.center, style: TextStyle(color: WaveColors.muted, fontSize: 12)),
            ],
          ),
        ),
      ),
    );
  }
}
