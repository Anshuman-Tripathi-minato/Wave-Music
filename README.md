<p align="center"><img src="web/assets/logo-wide.webp" alt="Wave Music" width="520"></p>

# Wave Music

**▶ Live: [https://anshuman-tripathi-minato.github.io/Wave-Music/](https://anshuman-tripathi-minato.github.io/Wave-Music/)**: open it, tap *Start a room*, share the link. Nothing to install.

Wave Music takes the audio playing on one device (the **host**) and plays it on many other laptops and phones at the same moment. It has two modes:

| | **Internet mode** (default) | **Wi-Fi mode** |
|--|--|--|
| Devices need | any internet: Wi-Fi, mobile data, hotspot, all mixed | the same Wi-Fi or hotspot as the host |
| Server you run | none: static pages (e.g. GitHub Pages), no database | `npm start` on the host laptop |
| Host can be | desktop Chrome/Edge (tab audio), or any phone/laptop (music file) | desktop Chrome/Edge |
| Audio path | directly host → each device (WebRTC), Opus 96 kbps | host → Wave Server → devices, PCM tiers A/B/C |
| Typical latency | 60–100 ms same network, 120–250 ms mobile data (auto) | 60–150 ms (auto) |
| Devices | up to 20 (host upload ≈ 0.2 Mbps each) | 10 target, 20 stretch |
| Native app | not yet (browser only) | Android and iOS app |

- **Wave Host Page**: captures the audio, shows and controls every device. Internet mode: `p2p/host.html`. Wi-Fi mode: `http://localhost:3000/host`.
- **Wave Web Client**: listeners open a link or scan a QR code. Nothing to install.
- **Wave Server** (Wi-Fi mode only): Node.js, runs on the host laptop and fans the audio out.
- **Wave Mobile** (Wi-Fi mode): Android and iOS app (Flutter UI with native Oboe / AVAudioEngine audio). See [mobile/README.md](mobile/README.md).

Latency is **automatic** in both modes: every device measures how long frames take to become playable on it (network + decoding + its own audio output), and the host picks the lowest shared delay the slowest device can keep up with. The buffer is no longer a fixed 400 ms.

---

## Internet mode (no server, any network)

### Put the pages online once (free)

Internet mode is plain static files in `web/`. Browsers allow encryption, Opus and screen-wake only on `https://` pages, so host them on any free static host:

- **GitHub Pages** (included): push this repo to GitHub, open *Settings → Pages*, set *Source* to **GitHub Actions**. The workflow in `.github/workflows/pages.yml` publishes `web/` on every push to `main`. This repo is live at **https://anshuman-tripathi-minato.github.io/Wave-Music/**. For your own fork the link is `https://<user>.github.io/<repo>/`.
- Or drag the `web/` folder onto Netlify Drop or Cloudflare Pages.

No build step and nothing to configure. Nothing about your sessions is stored anywhere.

**After every push**, check *Actions → Deploy Wave Music to GitHub Pages* for a green ✅. If a run is red because of a GitHub hiccup ("Fetching artifact metadata failed"), open **that newest run** and press **Re-run all jobs**. Re-running an older run publishes the older version. Browsers cache the site for up to 10 minutes, so reload with **Ctrl + Shift + R**.

### Use it

1. On the host, open **https://anshuman-tripathi-minato.github.io/Wave-Music/** and tap **Start a room**.
2. Pick the source:
   - **Tab / system audio** (desktop Chrome/Edge): choose the tab that plays music and tick *Share tab audio*.
   - **App / system sound**: everything the computer plays (VLC, the Spotify app, games). See *Sharing VLC and other apps* below.
   - **Music file**: any phone or laptop can host songs stored on it.
   - **Test tone**: for checking sync.
3. Press **Start**, then share the link (Copy / Share / QR). Each listener opens it on Wi-Fi or mobile data and taps **Join the wave**.

The room link stays the same across reloads, so listeners can bookmark it. **New room** makes a new link, and old links stop working.

### Sharing VLC and other apps

Chrome can only share sound from a **Chrome tab** on Linux and macOS: picking a *Window* or *Entire screen* gives no audio ("To share audio, share a tab instead"). For desktop apps use **App / system sound**:

- **Linux**: Chrome hides the speakers' "Monitor" device, so create a visible one once, in the project folder:
  ```bash
  ./scripts/linux-system-sound.sh --install   # adds "Wave - system sound", also after reboots (undo: --remove)
  ```
  Then in Wave:
  1. Click **App / system sound** (not *Tab / system audio*).
  2. Allow the **microphone** prompt. Chrome needs it to list sound devices, and nothing is recorded from the mic.
  3. Click **Refresh list**, pick **🔊 Wave - system sound**, then press **Start**.
  4. Play the video in VLC. The **L / R level bars** move when sound is going out.

  Without `--install`, the script works only while its terminal stays open. Check it is running with `systemctl --user status wave-system-sound`.
- **Windows**: easiest is *Tab / system audio* → **Entire screen** → tick **Share system audio**. Or enable *Stereo Mix* (Sound settings → Recording) and pick it under App / system sound.
- **macOS**: install BlackHole, send your output to it, and pick it under App / system sound.

The host computer's own speakers keep playing the sound directly, a little ahead of everyone else, so turn them down or use headphones on the host.

### How it connects (and what it can't do)

- The link's `#r=<room>.<key>` part never leaves the device: browsers don't send the `#` part to any server. Devices use free public MQTT relays (EMQX, HiveMQ, Mosquitto, all at once, so one being down doesn't matter) **only to introduce themselves**. The relays see AES-GCM-encrypted handshakes on a random topic, nothing else.
- Each listener then connects **directly** to the host over WebRTC (public STUN for NAT traversal). The audio never passes through a relay or server.
- **Limit:** there is no TURN relay. About 5–15 % of mobile-carrier and corporate networks (symmetric NAT / CGNAT) block direct links. The host table shows such devices as *could not connect directly*. Switch that device (or the host) to Wi-Fi or another network. If you have a TURN server, set it once per device in the browser console: `localStorage['wave.iceServers'] = '[{"urls":"turn:host:3478","username":"u","credential":"p"}]'`.
- Keep the host page open and in the foreground. On a phone host, keep the screen on (Wave asks for a wake lock).

## Wi-Fi mode: quick start

Needs Node.js 18.17+ (LTS) and desktop Chrome or Edge on the host laptop.

```bash
npm install
npm start
```

The terminal prints the dashboard address, the join link and a QR code:

```
  Host dashboard (open on THIS laptop in Chrome/Edge):  http://localhost:3000/host
  Join from phones/laptops on the same Wi-Fi:            http://192.168.1.20:3000/
  [QR code]
```

1. On the host laptop, open **http://localhost:3000/host** in Chrome or Edge.
2. Click **Start capture**, pick the **Chrome tab** that plays your music, tick **"Share tab audio"**, then click Share.
3. On each phone or laptop, scan the QR code (or type the link) and tap **Join the wave**.

### Sharing tab audio, step by step

- In the picker, choose the **Chrome Tab** tab and select the tab with YouTube, Spotify Web, SoundCloud or similar.
- Leave **"Share tab audio"** switched on (bottom left of the picker). Without it Wave shows *"No audio was shared"*.
- To share **all system audio** on Windows, pick **Entire screen** and tick **"Share system audio"**. macOS can't share system audio from the browser, so use a tab.
- **Silence the tab on this laptop** (on by default) stops the tab playing out of the host's own speakers. Without it the host plays the sound one latency (60–400 ms) before everyone else, which sounds like an echo. Tick **Also play here, in sync** to have the host laptop play in sync like every other device.

### Options

```bash
npm start -- --pin 4821            # require a room PIN
npm start -- --max-clients 30      # admission limit (default 20)
npm start -- --latency 600         # initial target latency, 150-2000 ms
npm start -- --uplink-mbps 60      # tell the capacity panel your real Wi-Fi throughput
npm start -- --https               # also serve HTTPS on :3443 (self-signed)
npm start -- --debug               # verbose structured logs
npm start -- --help
```

`--https` makes phone browsers treat the page as a secure context. That enables PWA install ("Add to Home screen" as an app), the Screen Wake Lock and service workers. Phones will warn about the self-signed certificate once. Accept it, or keep using plain `http://` (it plays the same way).

---

## Network: router vs hotspot (read this for 5+ devices)

Each device gets its own copy of the stream, so the host's upload bandwidth grows with every device you add.

| Devices | Tier A (48 kHz stereo) | Tier B (48 kHz mono) | Tier C (24 kHz mono) | Recommended |
|--:|--:|--:|--:|--|
| 1  | 1.5 Mbps  | 0.8 Mbps  | 0.4 Mbps | A |
| 5  | 7.7 Mbps  | 3.9 Mbps  | 2.0 Mbps | A on any Wi-Fi |
| 8  | 12.4 Mbps | 6.2 Mbps  | 3.2 Mbps | A on 5 GHz, else B |
| 10 | 15.5 Mbps | 7.8 Mbps  | 3.9 Mbps | A on a 5 GHz router, else B |
| 15 | 23.2 Mbps | 11.7 Mbps | 5.9 Mbps | B, C for weak links |
| 20 | 30.9 Mbps | 15.6 Mbps | 7.9 Mbps | B on a 5 GHz router, else C |

(Rates include headers and WebSocket framing: 48 kHz × 16 bit × 2 ch = 1536 kbps of audio, plus about 10 kbps of overhead.)

- **Up to about 5 devices:** a phone hotspot or any home Wi-Fi works.
- **5 to 10 devices:** prefer a router, on **5 GHz**. Many phone hotspots only allow 5 to 10 clients: an **iPhone allows about 5**, **Android usually 8 to 10**, **Windows Mobile Hotspot about 8**. Wave detects common hotspot address ranges and warns you in the dashboard.
- **10 to 20 devices:** use a **dual-band router**. Put the host laptop on 5 GHz, or better on Ethernet. Older phones can stay on 2.4 GHz. Wave adapts each device's tier on its own.
- Wi-Fi airtime is shared. A phone with a weak signal uses more airtime for the same data, so moving it closer helps every other device too.

### Quality tiers

Wave picks a tier for each device and changes it as conditions change:

- **Tier A**: 48 kHz stereo PCM, best quality.
- **Tier B**: 48 kHz mono PCM, half the bandwidth.
- **Tier C**: 24 kHz mono PCM, a quarter of the bandwidth, for weak links or many devices.

A device moves down a tier when it drops frames, runs short of buffer or has high RTT. It moves back up only after 15 s of clean playback, and that wait doubles if the link keeps flapping. A device is never moved up if the network budget can't afford it. The host can force a tier for everyone (**Global quality tier**) or for one device (the tier dropdown in its row). Tier switches happen at a frame boundary with a short crossfade, on the same timeline.

---

## Dashboard tour

- **Capture**: Start/Stop, L/R level meter, global volume, target latency (150 to 2000 ms), global tier, calibration click track. With more than 8 devices it suggests 600 ms latency.
- **Invite devices**: QR code, join link, PIN status.
- **Network capacity**: measured outgoing Mbps, planned Mbps, the budget (configured, measured, or a 40 Mbps default), server CPU, and per-tier counts. Warnings appear above 75 % load and near hotspot limits. Wave learns the real limit when several devices struggle at the same time.
- **Devices** (sortable and filterable, built for 20 rows): name (double-click to rename), type and IP, status (connected / buffering / struggling), sync error and output latency, tier with an override, RTT, buffer health bar, received kbps, drops and underruns, volume, mute, delay (−500 to +500 ms), resync and kick. The **worst devices** (up to 3 with real problems) are highlighted in red.
- **Bulk actions**: mute all, unmute all, set all volumes, resync all, kick all.
- **Available devices**: devices seen before but offline. Their name, volume, delay and tier are restored when they rejoin.

### Calibration

Click **Start click track**. Every device then hears a click once per second instead of the music. On each phone, open Calibrate (app) or the calibration card (web), and tap along with 8 clicks. Wave sets that device's delay from the median tap error. Use **delay** by hand to line up a device with a speaker across the room.

---

## Tuning tips

- **Latency is automatic** (both modes). Wave starts at a safe value, then within a few seconds drops to *slowest device's p98 transit + 35 ms*. It rises at once if a device starts struggling (a short gap of silence) and steps down slowly when things calm down. Moving the latency slider switches to manual; tick *Auto* to go back. `npm start -- --fixed-latency` turns auto off in Wi-Fi mode.
- One device on bad mobile data raises the latency for everyone (they must share it to stay in sync). Its *Delay to device* column shows who it is.
- Bluetooth adds 100 to 300 ms. Wave measures and compensates for it (web: `getOutputTimestamp`/`outputLatency`; Android: Oboe timestamps; iOS: `AVAudioSession.outputLatency`), but some headsets report it wrong. Fine-tune with Calibrate or the delay box.
- Plug the host laptop in. Power saving on Wi-Fi adds jitter.
- `npm start -- --uplink-mbps N` with a measured value (for example from a speed test between two laptops) makes the capacity panel accurate from the start.

---

## Troubleshooting

| Symptom | Fix |
|--|--|
| **"No audio was shared"** | Start again and leave "Share tab audio" ticked. Pick a *tab*, not a window (windows have no audio on macOS/Linux). |
| **Echo on the host laptop** | Keep "Silence the tab on this laptop" on. To hear music on the host too, tick "Also play here, in sync". |
| **Phones can't open the link** | They must be on the same network. Guest Wi-Fi and some routers use **client (AP) isolation**, which blocks devices from talking to each other. Use a phone hotspot, or turn isolation off in the router. Turn off VPNs. Allow Node.js through the host's firewall (Windows asks the first time: tick *Private networks*). |
| **Page loads but stays "Reconnecting"** | A VPN, proxy or firewall is blocking WebSockets. The client shows this diagnosis on its own. |
| **Crackling / dropouts** | Weak Wi-Fi. Move closer, use 5 GHz, raise latency to 600+ ms, or force Tier B/C for that device. Check its buffer bar and drops in the dashboard. |
| **One device drifts out of sync** | Press **Resync** on its row, or Resync all. After changing headphones or Bluetooth, a resync re-measures output latency. If it's always early or late by the same amount, set its delay or use Calibrate. |
| **iPhone is silent** | iPhones mute web audio when the ring/silent switch is on. Wave plays a silent `<audio>` element during Join to work around this, but if the phone is still silent, flip the switch off or use the iOS app. Keep Safari in the foreground (web) or use the app for screen-off playback. |
| **Android web stops with the screen off** | Browsers pause background pages. Keep the screen on (Wave asks for a wake lock over HTTPS) or use the Android app. |
| **App killed in the background (Android)** | In the app: Settings → *Keep playing in the background* (battery exemption). Xiaomi/Redmi/POCO: Autostart on, Battery saver "No restrictions". Oppo/Realme/OnePlus: allow background activity, lock the app in Recents. Vivo/iQOO: allow high background power use. Samsung: add to "Never sleeping apps". See dontkillmyapp.com. |
| **Internet mode: "could not connect directly"** | That device's network blocks peer-to-peer links (strict carrier NAT, office/school Wi-Fi). Put it on Wi-Fi or another network, or add a TURN server (see Internet mode). |
| **Internet mode: "Waiting for the host"** | The host page isn't open or has no internet. Relays can also be blocked on some school/office networks. |
| **Internet mode: VLC / app sound not sent ("No audio was shared")** | On Linux and macOS, Chrome's Window/Entire screen picker never carries sound. Use **App / system sound** with "Wave - system sound" (Linux, `./scripts/linux-system-sound.sh --install`) or BlackHole (macOS). |
| **Internet mode: "Wave - system sound" missing from the list** | Run the script above, then **Refresh list**. Allow the microphone prompt, or Chrome hides device names. |
| **Internet mode: new buttons/fixes not showing on the live site** | The last deploy failed or isn't finished (see *Put the pages online once*), or the browser cached the old page: **Ctrl + Shift + R**. |
| **Internet mode: link opens but says incomplete** | Some chat apps cut the `#r=…` part. Share with the Copy button or the QR code. |
| **"Room full"** | Raise `--max-clients` or kick idle devices. |
| **Port 3000 in use** | `npm start -- --port 3100` |

---

## Testing

```bash
npm test                                  # unit tests: protocol + fuzz, clock, jitter buffer, drift, tiers, DSP
npm run loadtest -- --clients 10          # N virtual clients over simulated latency/jitter/loss
npm run loadtest -- --clients 20 --jitter 20 --loss 0.2 --duration 60
npm run chaos                             # churn + throttled + frozen clients
npm run e2e:p2p -- --listeners 3          # internet mode in real headless Chrome (needs internet)
```

`e2e:p2p` serves `web/` as plain static files, opens the host page (test tone) and N listeners, each in its own browser profile, using the real public relays and STUN. It checks every listener plays Opus in sync (clock error < 2 ms), that auto latency settles where the slowest device needs it, and that nothing drops after warm-up. Add `--shots <dir>` for screenshots.

Pass criteria: with 10 clients, skew < 30 ms, < 0.5 % frames dropped, server CPU < 30 %. Measured results and the manual 10-device plan are in [docs/DESIGN.md](docs/DESIGN.md) and [docs/TEST_PLAN.md](docs/TEST_PLAN.md).

## Project layout

```
server/      Wave Server (Express + ws): room, fan-out, tiers, capacity, discovery
web/
  index.html Landing page (internet mode)
  p2p/       Internet mode: host + join pages, encrypted MQTT signaling, WebRTC, Opus (WebCodecs)
  vendor/    QR code generator, bundled for the browser (npm run vendor)
  host/      Wi-Fi mode host dashboard + capture AudioWorklet (also used by internet mode)
  client/    Wi-Fi mode web client (PWA)
  shared/    Protocol, clock sync, jitter buffer, drift control, tiers, DSP, player (used by browser, server and tests)
  assets/    Logo, icons, theme
mobile/      Flutter app + Android (Kotlin, C++/Oboe) + iOS (Swift/AVAudioEngine)
loadtest/    Load, chaos and internet-mode end-to-end tests
test/        Unit tests (node --test)
docs/        Design note and test plan
.github/     GitHub Pages deploy workflow
```
