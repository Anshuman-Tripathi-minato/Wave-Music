import 'dart:io';

import 'package:flutter/material.dart';

import '../audio_engine.dart';
import '../theme.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key});
  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  final nameCtl = TextEditingController();
  final pinCtl = TextEditingController();
  bool? batteryExempt;

  @override
  void initState() {
    super.initState();
    if (Platform.isAndroid) {
      PlatformServices.isBatteryExempt().then((v) => mounted ? setState(() => batteryExempt = v) : null);
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final c = WaveScope.of(context);
    if (nameCtl.text.isEmpty) nameCtl.text = c.name;
    if (pinCtl.text.isEmpty) pinCtl.text = c.pin;
  }

  @override
  Widget build(BuildContext context) {
    final c = WaveScope.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('Settings')),
      body: ListView(
        padding: const EdgeInsets.all(18),
        children: [
          TextField(
            controller: nameCtl,
            maxLength: 40,
            decoration: const InputDecoration(labelText: 'Device name'),
            onSubmitted: c.setName,
          ),
          TextField(
            controller: pinCtl,
            obscureText: true,
            decoration: const InputDecoration(labelText: 'Room PIN (if the host set one)'),
            onSubmitted: c.setPin,
          ),
          const SizedBox(height: 12),
          FilledButton(
            onPressed: () {
              c.setName(nameCtl.text);
              c.setPin(pinCtl.text);
              ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Saved')));
            },
            child: const Text('Save'),
          ),
          const Divider(height: 40),
          Text('Manual delay: ${c.delayMs.round()} ms'),
          Slider(value: c.delayMs.clamp(-500, 500), min: -500, max: 500, divisions: 200, onChanged: c.joined ? c.setDelay : null),
          SwitchListTile(
            title: const Text('Show stats'),
            value: c.showStats,
            onChanged: c.setShowStats,
          ),
          if (c.joined)
            ListTile(
              leading: const Icon(Icons.sync),
              title: const Text('Resync now'),
              subtitle: const Text('Rebuild the playback timeline (after switching headphones/speakers).'),
              onTap: c.resync,
            ),
          if (Platform.isAndroid) ...[
            const Divider(height: 40),
            ListTile(
              leading: Icon(Icons.battery_saver, color: batteryExempt == false ? WaveColors.warn : WaveColors.ok),
              title: const Text('Keep playing in the background'),
              subtitle: Text(batteryExempt == false
                  ? 'Battery optimisation may stop Wave with the screen off. Tap to allow Wave to run.'
                  : 'Wave is allowed to run in the background.'),
              onTap: () async {
                await PlatformServices.requestBatteryExemption();
                final v = await PlatformServices.isBatteryExempt();
                if (mounted) setState(() => batteryExempt = v);
              },
            ),
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 16),
              child: Text(
                'Xiaomi/Redmi/POCO: enable Autostart and set Battery saver to "No restrictions". '
                'Oppo/Realme/OnePlus: allow background activity and lock the app in Recents. '
                'Vivo/iQOO: allow high background power use. Samsung: add Wave to "Never sleeping apps". '
                'See dontkillmyapp.com for your model.',
                style: TextStyle(color: WaveColors.muted, fontSize: 12),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
