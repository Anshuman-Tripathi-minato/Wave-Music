// LAN address discovery and hotspot heuristics.

import os from 'node:os';

const VIRTUAL_IF = /^(docker|br-|veth|virbr|vmnet|vboxnet|utun|tun|tap|zt|tailscale|wg|lo|llw|awdl|anpi|bridge|ham|vEthernet)/i;

/** All IPv4 LAN addresses, best guess first (Wi-Fi/Ethernet private ranges, non-virtual). */
export function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      out.push({ iface: name, address: a.address, virtual: VIRTUAL_IF.test(name), score: score(name, a.address) });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

function score(name, ip) {
  let s = 0;
  if (!VIRTUAL_IF.test(name)) s += 10;
  if (/^(wl|wlan|wi-?fi|en|eth|Ethernet|Wireless)/i.test(name)) s += 5;
  if (ip.startsWith('192.168.')) s += 4;
  else if (ip.startsWith('10.')) s += 3;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) s += 2;
  if (ip.startsWith('169.254.')) s -= 20; // link-local: no DHCP, probably isolated
  return s;
}

/**
 * Recognise common hotspot subnets so the dashboard can warn about client limits.
 * These are defaults vendors ship; a match is a hint, not proof.
 */
export function hotspotHints(addresses = lanAddresses()) {
  const hints = [];
  for (const a of addresses) {
    if (a.virtual) continue;
    if (a.address.startsWith('192.168.137.')) {
      hints.push({ kind: 'windows-hotspot', address: a.address, maxClients: 8,
        text: 'This laptop looks like a Windows Mobile Hotspot (192.168.137.x). Windows allows about 8 clients; use a router for more.' });
    } else if (a.address.startsWith('172.20.10.')) {
      hints.push({ kind: 'iphone-hotspot', address: a.address, maxClients: 5,
        text: 'Connected to an iPhone Personal Hotspot (172.20.10.x). iPhones allow about 5 Wi-Fi clients and are 2.4/5 GHz limited; use a router for more devices.' });
    } else if (/^192\.168\.(43|49|232)\./.test(a.address)) {
      hints.push({ kind: 'android-hotspot', address: a.address, maxClients: 10,
        text: 'Connected to an Android phone hotspot. Most allow 5-10 clients; prefer 5 GHz if the phone supports it, or use a router.' });
    } else if (a.address.startsWith('192.168.12.') || a.address.startsWith('10.42.0.')) {
      hints.push({ kind: 'linux-hotspot', address: a.address, maxClients: 10,
        text: 'This looks like a laptop/phone hotspot. Client limits are often 8-10; a dual-band router is recommended for 10+ devices.' });
    }
    if (a.address.startsWith('169.254.')) {
      hints.push({ kind: 'link-local', address: a.address, maxClients: 0,
        text: `Interface ${a.iface} has a link-local address (169.254.x.x): it got no DHCP lease. Phones probably cannot reach it.` });
    }
  }
  return hints;
}

export function isLoopback(addr) {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.');
}

export function cleanAddr(addr) {
  return (addr || '').replace(/^::ffff:/, '');
}

/** Rough device type from a user-agent string. */
export function deviceTypeFromUA(ua = '') {
  if (/WaveMusicApp\/android/i.test(ua)) return 'android-app';
  if (/WaveMusicApp\/ios/i.test(ua)) return 'ios-app';
  if (/WaveLoadTest/i.test(ua)) return 'virtual';
  if (/iPhone|iPod/i.test(ua)) return 'iphone';
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua))) return 'ipad';
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'android' : 'android-tablet';
  if (/Windows|Macintosh|Linux|CrOS/i.test(ua)) return 'laptop';
  return 'unknown';
}
