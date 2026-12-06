// Connected: status, tier, volume, buffer health, quick actions.

import 'package:flutter/material.dart';

import '../protocol.dart';
import '../theme.dart';

class ConnectedScreen extends StatelessWidget {
  const ConnectedScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final c = WaveScope.of(context);
    final status = c.statusText;
    final ok = status == 'In sync';
    final health = (c.bufferMs / (c.targetLatencyMs <= 0 ? 400 : c.targetLatencyMs)).clamp(0.0, 1.0);
    final healthColor = health > 0.7 ? WaveColors.ok : health > 0.4 ? WaveColors.warn : WaveColors.bad;
    return Scaffold(
      appBar: AppBar(
        title: const WaveLogo(width: 150),
        actions: [IconButton(icon: const Icon(Icons.settings_outlined), onPressed: () => Navigator.pushNamed(context, '/settings'))],
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(18),
          children: [
            Card(
              child: Padding(
                padding: const EdgeInsets.all(18),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(children: [
                      Container(
                        width: 10,
                        height: 10,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: ok ? WaveColors.ok : WaveColors.warn,
                          boxShadow: [BoxShadow(color: (ok ? WaveColors.ok : WaveColors.warn).withValues(alpha: 0.7), blurRadius: 8)],
                        ),
                      ),
                      const SizedBox(width: 8),
                      Text(status, style: const TextStyle(fontWeight: FontWeight.w600)),
                      const Spacer(),
                      _TierBadge(tier: c.tier),
                    ]),
                    const SizedBox(height: 16),
                    const Text('Playing as', style: TextStyle(color: WaveColors.muted, fontSize: 12)),
                    Text(c.name, style: const TextStyle(fontSize: 24, fontWeight: FontWeight.w700)),
                    if (c.lastServer != null)
                      Text('on ${c.lastServer!.display}', style: const TextStyle(color: WaveColors.muted, fontSize: 12)),
                    const SizedBox(height: 18),
                    Row(children: [
                      const Text('Volume', style: TextStyle(color: WaveColors.muted)),
                      const Spacer(),
                      Text('${(c.volume * 100).round()}%'),
                    ]),
                    Slider(value: c.volume.clamp(0, 1.5), min: 0, max: 1.5, onChanged: c.setVolume),
                    Row(children: [
                      const Text('Buffer health', style: TextStyle(color: WaveColors.muted)),
                      const Spacer(),
                      Text('${c.bufferMs.round()} ms'),
                    ]),
                    const SizedBox(height: 6),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(8),
                      child: LinearProgressIndicator(value: health, minHeight: 8, color: healthColor, backgroundColor: const Color(0xFF0D1120)),
                    ),
                    const SizedBox(height: 18),
                    Row(children: [
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: c.toggleMute,
                          icon: Icon(c.muted ? Icons.volume_off : Icons.volume_up),
                          label: Text(c.muted ? 'Unmute' : 'Mute'),
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: () => Navigator.pushNamed(context, '/calibration'),
                          icon: const Icon(Icons.tune),
                          label: const Text('Calibrate'),
                        ),
                      ),
                    ]),
                    const SizedBox(height: 10),
                    SizedBox(
                      width: double.infinity,
                      child: OutlinedButton.icon(
                        style: OutlinedButton.styleFrom(foregroundColor: WaveColors.bad),
                        onPressed: () => c.leave(),
                        icon: const Icon(Icons.logout),
                        label: const Text('Leave'),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            if (c.calibrationOn)
              Card(
                child: ListTile(
                  leading: const Icon(Icons.graphic_eq, color: WaveColors.cyan),
                  title: const Text('Host is playing the calibration clicks'),
                  subtitle: const Text('Open Calibrate and tap along to fine-tune this phone.'),
                  onTap: () => Navigator.pushNamed(context, '/calibration'),
                ),
              ),
            if (c.error != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(c.error!, style: const TextStyle(color: WaveColors.warn)),
              ),
            if (c.showStats) _StatsCard(),
            const Padding(
              padding: EdgeInsets.all(12),
              child: Text(
                'Wave keeps playing with the screen off. Use the notification to mute or leave.',
                textAlign: TextAlign.center,
                style: TextStyle(color: WaveColors.muted, fontSize: 12),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _TierBadge extends StatelessWidget {
  final int? tier;
  const _TierBadge({required this.tier});
  @override
  Widget build(BuildContext context) {
    final colors = [WaveColors.cyan, WaveColors.blue, WaveColors.violet];
    final color = tier != null && tier! >= 0 && tier! < 3 ? colors[tier!] : WaveColors.muted;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(border: Border.all(color: color), borderRadius: BorderRadius.circular(8)),
      child: Text('Tier ${tierName(tier)}', style: TextStyle(color: color, fontWeight: FontWeight.w700)),
    );
  }
}

class _StatsCard extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    final c = WaveScope.of(context);
    final lines = [
      'conn      ${c.connState}${c.synced ? ' · synced' : ''}',
      'stream    ${c.streamState}',
      'rtt       ${c.rttMs.toStringAsFixed(1)} ms',
      'sync err  ${c.syncErrorMs.toStringAsFixed(1)} ms',
      'out lat   ${c.outputLatencyMs.round()} ms',
      'buffer    ${c.bufferMs.round()} / ${c.targetLatencyMs.round()} ms',
      'delay     ${c.delayMs.round()} ms',
      'dropped   ${c.dropped}   underruns ${c.underruns}',
      'rx        ${c.rxKbps} kbps',
    ];
    return Card(
      color: Colors.black,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Text(lines.join('\n'), style: const TextStyle(fontFamily: 'monospace', fontSize: 12, color: Color(0xFFBFE9FF))),
      ),
    );
  }
}
