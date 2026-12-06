// Command-line configuration for the Wave Server.
// Usage: npm start -- [--port 3000] [--https] [--https-port 3443] [--pin 1234]
//        [--max-clients 20] [--latency 400] [--uplink-mbps 40] [--debug]
//        [--data-dir ./.wave-data] [--no-mdns] [--allow-remote-host] [--quiet]

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const cfg = {
    port: Number(env.WAVE_PORT) || 3000,
    https: false,
    httpsPort: Number(env.WAVE_HTTPS_PORT) || 3443,
    pin: env.WAVE_PIN || '',
    maxClients: 20,
    latencyMs: 400,
    autoLatency: true,
    uplinkMbps: 0, // 0 = unknown: learn it from measurements, assume 40 until then
    debug: false,
    quiet: false,
    mdns: true,
    allowRemoteHost: false,
    dataDir: path.join(ROOT, '.wave-data'),
    host: '0.0.0.0',
    root: ROOT,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--port': cfg.port = int(next(), 'port', 1, 65535); break;
      case '--https': cfg.https = true; break;
      case '--https-port': cfg.httpsPort = int(next(), 'https-port', 1, 65535); break;
      case '--pin': cfg.pin = String(next() || ''); break;
      case '--max-clients': cfg.maxClients = int(next(), 'max-clients', 1, 200); break;
      case '--latency': cfg.latencyMs = int(next(), 'latency', 60, 2000); break;
      case '--fixed-latency': cfg.autoLatency = false; break;
      case '--uplink-mbps': cfg.uplinkMbps = int(next(), 'uplink-mbps', 1, 10000); break;
      case '--data-dir': cfg.dataDir = path.resolve(next()); break;
      case '--bind': cfg.host = String(next()); break;
      case '--debug': cfg.debug = true; break;
      case '--quiet': cfg.quiet = true; break;
      case '--no-mdns': cfg.mdns = false; break;
      case '--allow-remote-host': cfg.allowRemoteHost = true; break;
      case '--help': case '-h': cfg.help = true; break;
      default:
        throw new Error(`Unknown option ${a}. Run with --help.`);
    }
  }
  if (cfg.pin && !/^[0-9A-Za-z]{3,12}$/.test(cfg.pin)) throw new Error('--pin must be 3-12 letters/digits');
  return cfg;
}

function int(v, name, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`--${name} must be an integer ${min}-${max}`);
  return n;
}

export const HELP = `Wave Music server

  npm start -- [options]

  --port N             HTTP port (default 3000)
  --https              Also serve HTTPS with a self-signed cert (enables PWA install,
                       wake lock and AudioWorklet on phones)
  --https-port N       HTTPS port (default 3443)
  --pin CODE           Require a room PIN to join
  --max-clients N      Admission limit (default 20)
  --latency MS         Starting target latency 60-2000 (default 400; auto mode then
                       lowers it to what the slowest device needs)
  --fixed-latency      Keep the latency fixed (turn auto latency off)
  --uplink-mbps N      Known usable Wi-Fi throughput, for the capacity panel
  --data-dir DIR       Where remembered devices are stored (default ./.wave-data)
  --no-mdns            Do not advertise _wavemusic._tcp
  --allow-remote-host  Allow the host dashboard from another machine (needs --https)
  --debug              Verbose structured logs
  --quiet              Only warnings and errors
`;
