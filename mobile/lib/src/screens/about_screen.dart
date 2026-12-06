import 'package:flutter/material.dart';

import '../theme.dart';

class AboutScreen extends StatelessWidget {
  const AboutScreen({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('About')),
      body: ListView(
        padding: const EdgeInsets.all(24),
        children: const [
          Center(child: WaveLogo(width: 280)),
          SizedBox(height: 24),
          Text('Wave Music 1.0.0', textAlign: TextAlign.center, style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700)),
          SizedBox(height: 12),
          Text(
            'Plays the audio from a host laptop on many phones and laptops at the same moment, over your own Wi-Fi or hotspot. '
            'Nothing leaves your local network.',
            textAlign: TextAlign.center,
            style: TextStyle(color: WaveColors.muted, height: 1.4),
          ),
          SizedBox(height: 24),
          Text('How it stays in sync', style: TextStyle(fontWeight: FontWeight.w700)),
          SizedBox(height: 6),
          Text(
            '• Every device measures its clock against the host several times a minute.\n'
            '• Each 20 ms block of audio carries the time it was captured; every device plays it at capture time + the same latency.\n'
            '• The native audio engine accounts for speaker/Bluetooth latency and nudges playback speed by at most 0.4 % to stay locked.',
            style: TextStyle(color: WaveColors.muted, height: 1.5),
          ),
          SizedBox(height: 24),
          Text('Tips', style: TextStyle(fontWeight: FontWeight.w700)),
          SizedBox(height: 6),
          Text(
            '• Use 5 GHz Wi-Fi or a router for more than 5-8 devices.\n'
            '• Bluetooth speakers add 100-300 ms; Wave compensates, use Calibrate to fine-tune.\n'
            '• If Android stops playback with the screen off, allow background use in Settings.',
            style: TextStyle(color: WaveColors.muted, height: 1.5),
          ),
        ],
      ),
    );
  }
}
