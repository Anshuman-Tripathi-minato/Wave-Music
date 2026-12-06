// Discover: mDNS list, QR scan, manual IP, device name.

import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../discovery.dart';
import '../theme.dart';
import '../wave_controller.dart';

class DiscoverScreen extends StatefulWidget {
  const DiscoverScreen({super.key});
  @override
  State<DiscoverScreen> createState() => _DiscoverScreenState();
}

class _DiscoverScreenState extends State<DiscoverScreen> {
  List<ServerTarget> servers = [];
  bool scanning = false;
  final nameCtl = TextEditingController();
  final ipCtl = TextEditingController();

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final c = WaveScope.of(context);
    if (nameCtl.text.isEmpty) nameCtl.text = c.name;
    if (ipCtl.text.isEmpty && c.lastServer != null) ipCtl.text = '${c.lastServer!.host}:${c.lastServer!.port}';
  }

  @override
  void initState() {
    super.initState();
    _scan();
  }

  Future<void> _scan() async {
    setState(() => scanning = true);
    final found = await WaveDiscovery.scan();
    if (!mounted) return;
    setState(() {
      servers = found;
      scanning = false;
    });
  }

  Future<void> _join(ServerTarget t) async {
    final c = WaveScope.of(context);
    await c.setName(nameCtl.text);
    if (t.pinRequired && c.pin.isEmpty) {
      final pin = await _askPin();
      if (pin == null) return;
      await c.setPin(pin);
    }
    await c.join(t);
  }

  Future<String?> _askPin() {
    final ctl = TextEditingController();
    return showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Room PIN'),
        content: TextField(controller: ctl, autofocus: true, keyboardType: TextInputType.number, obscureText: true),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          TextButton(onPressed: () => Navigator.pop(ctx, ctl.text.trim()), child: const Text('Join')),
        ],
      ),
    );
  }

  Future<void> _scanQr() async {
    final result = await Navigator.of(context).push<String>(MaterialPageRoute(builder: (_) => const _QrScanPage()));
    if (result == null) return;
    final t = ServerTarget.parse(result);
    if (t == null) {
      _snack('That QR code is not a Wave Music link.');
      return;
    }
    ipCtl.text = '${t.host}:${t.port}';
    await _join(t);
  }

  void _snack(String s) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(s)));

  @override
  Widget build(BuildContext context) {
    final c = WaveScope.of(context);
    return Scaffold(
      appBar: AppBar(
        actions: [
          IconButton(icon: const Icon(Icons.settings_outlined), onPressed: () => Navigator.pushNamed(context, '/settings')),
          IconButton(icon: const Icon(Icons.info_outline), onPressed: () => Navigator.pushNamed(context, '/about')),
        ],
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(18),
          children: [
            const Center(child: WaveLogo(width: 300)),
            const SizedBox(height: 22),
            if (c.error != null)
              Card(
                color: const Color(0x22FF5A6E),
                child: Padding(padding: const EdgeInsets.all(14), child: Text(c.error!, style: const TextStyle(color: Color(0xFFFFB3BD)))),
              ),
            TextField(controller: nameCtl, decoration: const InputDecoration(labelText: 'Your device name'), maxLength: 40),
            const SizedBox(height: 8),
            GradientButton(label: 'Scan the host QR code', icon: Icons.qr_code_scanner, onPressed: _scanQr),
            const SizedBox(height: 22),
            Row(children: [
              const Text('ON THIS NETWORK', style: TextStyle(color: WaveColors.muted, letterSpacing: 1.2, fontSize: 12)),
              const Spacer(),
              if (scanning)
                const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
              else
                TextButton(onPressed: _scan, child: const Text('Search again')),
            ]),
            if (servers.isEmpty && !scanning)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 8),
                child: Text('No hosts found automatically. Scan the QR code or type the address shown on the host.',
                    style: TextStyle(color: WaveColors.muted)),
              ),
            for (final s in servers)
              Card(
                child: ListTile(
                  leading: Image.asset('assets/mark.png', width: 36),
                  title: Text(s.display),
                  subtitle: Text('${s.host}:${s.port}${s.pinRequired ? ' · PIN' : ''}'),
                  trailing: const Icon(Icons.play_arrow_rounded),
                  onTap: () => _join(s),
                ),
              ),
            const SizedBox(height: 18),
            const Text('MANUAL', style: TextStyle(color: WaveColors.muted, letterSpacing: 1.2, fontSize: 12)),
            const SizedBox(height: 8),
            Row(children: [
              Expanded(
                child: TextField(
                  controller: ipCtl,
                  keyboardType: TextInputType.url,
                  decoration: const InputDecoration(hintText: '192.168.1.20:3000'),
                ),
              ),
              const SizedBox(width: 10),
              FilledButton(
                onPressed: () {
                  final t = ServerTarget.parse(ipCtl.text);
                  if (t == null) return _snack('Enter the host address, e.g. 192.168.1.20:3000');
                  _join(t);
                },
                child: const Text('Join'),
              ),
            ]),
          ],
        ),
      ),
    );
  }
}

class _QrScanPage extends StatefulWidget {
  const _QrScanPage();
  @override
  State<_QrScanPage> createState() => _QrScanPageState();
}

class _QrScanPageState extends State<_QrScanPage> {
  bool done = false;
  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Scan host QR code')),
      body: MobileScanner(
        onDetect: (capture) {
          if (done) return;
          final v = capture.barcodes.firstOrNull?.rawValue;
          if (v == null) return;
          done = true;
          Navigator.pop(context, v);
        },
      ),
    );
  }
}
