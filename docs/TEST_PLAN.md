# Wave Music: test plan

## 1. Automated

| Suite | Command | What it covers |
|--|--|--|
| Unit | `npm test` | Frame encode/parse, validation, 20 000-case fuzz; clock estimator (convergence, jitter, outliers, clock step, ping staggering); jitter buffer (reorder, horizon, gaps, late frames, duplicates, tier crossfade pairs, restarts, overflow, long-pause discontinuity); drift controller (300 ppm lock, ±0.4 % cap, slew limit, hard resync); tier hysteresis (2-strike downgrade, severe, dwell, 15 s upgrade, flap penalty, capacity veto); DSP (decimator continuity across odd frame sizes, pass/stop band); send queue |
| Load | `npm run loadtest -- --clients 5\|10\|20` | Per-client drops and buffer, inter-client skew, server CPU/RSS/Mbps. **Pass:** 10 clients → skew p99 < 30 ms, drops < 0.5 %, CPU avg < 30 % |
| Load, harsh | `npm run loadtest -- --clients 20 --jitter 40 --loss 0.5 --target-latency 600 --duration 120` | Many devices on a poor network |
| Chaos | `npm run chaos` | 5 clients joining/leaving repeatedly, one throttled to 200 kbps, one frozen. **Pass:** the stable clients see no extra drops, skew stays tight, the bad clients are contained |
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
