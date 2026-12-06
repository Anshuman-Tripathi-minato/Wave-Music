# Wave Music: test plan

## 1. Automated

| Suite | Command | What it covers |
|--|--|--|
| Unit | `npm test` | Frame encode/parse, validation, 20 000-case fuzz; clock estimator (convergence, jitter, outliers, clock step, ping staggering); jitter buffer (reorder, horizon, gaps, late frames, duplicates, tier crossfade pairs, restarts, overflow, long-pause discontinuity); drift controller (300 ppm lock, ±0.4 % cap, slew limit, hard resync); tier hysteresis (2-strike downgrade, severe, dwell, 15 s upgrade, flap penalty, capacity veto); DSP (decimator continuity across odd frame sizes, pass/stop band); send queue |
| Load | `npm run loadtest -- --clients 5\|10\|20` | Per-client drops and buffer, inter-client skew, server CPU/RSS/Mbps. **Pass:** 10 clients → skew p99 < 30 ms, drops < 0.5 %, CPU avg < 30 % |
| Load, harsh | `npm run loadtest -- --clients 20 --jitter 40 --loss 0.5 --target-latency 600 --duration 120` | Many devices on a poor network |
| Chaos | `npm run chaos` | 5 clients joining/leaving repeatedly, one throttled to 200 kbps, one frozen. **Pass:** the stable clients see no extra drops, skew stays tight, the bad clients are contained |
| Internet mode E2E | `npm run e2e:p2p -- --listeners 3` | Real headless Chrome, real public relays + STUN, static file serving only. Opus delay constant, relay handshake, direct WebRTC link, clock error, Opus decode path, auto latency convergence, drops after warm-up. **Pass:** all listeners "In sync" on Opus, clock error < 2 ms, latency within −15/+40 ms of need, drops < 0.5 % |
| Mobile | `cd mobile && flutter test` | Dart clock estimator, header parsing, address parsing |

Run all of these before every release. CI suggestion: `npm test && npm run loadtest -- --clients 10 --duration 20 && npm run chaos -- --duration 20`.

## 2. Manual: 10-device session

**Devices:** 1 host laptop (Chrome) + 3 laptops (Chrome, Firefox, Safari) + 4 Android phones (two app, two Chrome; at least one Xiaomi/Oppo/Vivo/Samsung) + 2 iPhones (one app, one Safari).
**Network:** a dual-band router, host on 5 GHz. Repeat the core steps once on a phone hotspot.

| # | Step | Expected |
|--|--|--|
| 1 | `npm start`, open the dashboard, start capture of a YouTube tab with "Share tab audio" | Level meter moves; status "Live" |
| 2 | Start capture with "Share tab audio" unticked | Clear "No audio was shared" error |
| 3 | Join all 9 devices by QR / mDNS / manual IP | All rows "connected", buffers > 70 % within 2 s of joining; others don't glitch while each one joins |
| 4 | Listen in one room with all devices | No audible echo between devices; a clap track sounds like one source (≤ ~10 ms on wired/speaker outputs) |
| 5 | Global latency 400 → 800 → 300 ms | All devices follow within 1 s, short fade, no drift afterwards |
| 6 | Per-device volume, mute, delay (+200 ms), rename; bulk mute/unmute/set volume | Applied instantly; settings survive a reconnect and a server restart |
| 7 | Force global Tier C, then B, then Auto; force one device to A | Seamless switches (no click); Rx kbps matches the tier |
| 8 | Calibration: start the click track, tap on 2 phones | Delay set; clicks line up |
| 9 | Kick one device; it rejoins after 10 s | Others unaffected; device listed under Available while away |
| 10 | Join an 11th device with `--max-clients 10` | "Room full" message |
| 11 | Walk one phone to the edge of Wi-Fi range | That device drops to B/C; the others stay on their tier and unaffected; "worst device" highlight |
| 12 | **Screen off for 30 minutes** on all phones (apps; web where possible) | Still in sync after 30 min (skew check with the clap track); no crash; notification controls work (Android) |
| 13 | Pair a **Bluetooth speaker** to one phone mid-session | Plays in sync after about 1 s (route change → latency re-measured); fine-tune with Calibrate if the headset reports latency wrong |
| 14 | **Phone call** to an iPhone and an Android phone | They go silent during the call and rejoin in sync when it ends |
| 15 | **Wi-Fi off for 20 s** on one phone, then on | "Reconnecting…", then back in sync without user action (clock re-synced) |
| 16 | Host laptop switches Wi-Fi network / gets a new IP | Clients reconnect to the same address if it's still valid; otherwise rescan/rejoin; the dashboard shows the new URL/QR |
| 17 | Restart the server (`Ctrl+C`, `npm start`) | Clients show "server stopped", reconnect, resume; names/volumes/delays kept |
| 18 | Close the captured tab | Clients show "Host paused the music"; resuming capture continues seamlessly |
| 19 | Router with client isolation (guest network) | Client shows the isolation hint; README steps resolve it |
| 20 | Battery: 30 min playing, screen off | Note % drop per device (target < 8 %/30 min on the apps) |

**Record per run:** dashboard screenshot at 0/10/30 min (drops, underruns, buffer health, tier per device), server CPU, total Mbps, plus any audible issue with a timestamp.

## 3. Manual: internet mode

**Setup:** deploy `web/` to GitHub Pages (README). Host: desktop Chrome on home Wi-Fi. Listeners: 2 phones on **mobile data** (different carriers if possible), 1 phone on the same Wi-Fi, 1 laptop on a different Wi-Fi (e.g. a café or a phone hotspot).

| # | Step | Expected |
|--|--|--|
| 1 | Open `https://<site>/`, tap **Start a room**, Test tone, Start | Relays pill green (1–3 relays), link + QR shown |
| 2 | Each listener opens the link, taps Join | Within ~5 s "In sync", host table shows each with *same network* / *internet* and a delay |
| 3 | Listen to all devices side by side | Plucks line up (no audible echo between phones) |
| 4 | Watch *Latency* on the host | Drops from 250 ms to roughly the slowest *Delay to device* + 35 ms within ~10 s |
| 5 | Switch to Tab audio, share a music tab | Music plays everywhere; one short gap at the switch |
| 6 | Turn one phone's mobile data off for 10 s, then on | It shows "Reconnecting…", then rejoins by itself; others unaffected |
| 7 | Reload the host page and Start again | Listeners reconnect by themselves within ~5 s (same link) |
| 8 | Kick one phone | It shows "removed by the host" and can't rejoin until the host reloads |
| 9 | Phone host: open the site on a phone, Music file, pick a song, Start | Laptop and other phones play it in sync |
| 10 | Calibration: Start click track, tap along on a phone | Delay set, clicks line up |
| 11 | Old iPhone Safari (no Opus decoder) joins | Badge "PCM", plays in sync with the Opus devices |
| 12 | A listener on a strict corporate/carrier network | After ~15 s it shows "cannot connect directly…", host lists it as could not connect; no effect on others |

Record per device: link type, *Delay to device*, buffer, drops after 5 min, and whether it stayed in sync by ear.

