// mDNS discovery of Wave servers advertising _wavemusic._tcp on the LAN.

import 'dart:async';

import 'package:multicast_dns/multicast_dns.dart';

import 'audio_engine.dart';
import 'wave_controller.dart';

class WaveDiscovery {
  static const service = '_wavemusic._tcp.local';

  /// One discovery pass (about 3 s). Returns unique servers found.
  static Future<List<ServerTarget>> scan({Duration timeout = const Duration(seconds: 3)}) async {
    final found = <String, ServerTarget>{};
    await PlatformServices.acquireMulticast();
    final client = MDnsClient();
    try {
      await client.start();
      await for (final ptr in client
          .lookup<PtrResourceRecord>(ResourceRecordQuery.serverPointer(service), timeout: timeout)) {
        await for (final srv in client
            .lookup<SrvResourceRecord>(ResourceRecordQuery.service(ptr.domainName), timeout: timeout)) {
          var pinRequired = false;
          await for (final txt in client
              .lookup<TxtResourceRecord>(ResourceRecordQuery.text(ptr.domainName), timeout: const Duration(milliseconds: 800))) {
            pinRequired = txt.text.contains('pin=1');
          }
          await for (final ip in client
              .lookup<IPAddressResourceRecord>(ResourceRecordQuery.addressIPv4(srv.target), timeout: timeout)) {
            final label = ptr.domainName.replaceAll('.$service', '').replaceAll(r'\032', ' ');
            final key = '${ip.address.address}:${srv.port}';
            found[key] = ServerTarget(ip.address.address, srv.port, label: label, pinRequired: pinRequired);
          }
        }
      }
    } catch (_) {
      // Multicast can be blocked by the network; QR and manual IP still work.
    } finally {
      client.stop();
      await PlatformServices.releaseMulticast();
    }
    return found.values.toList();
  }
}
