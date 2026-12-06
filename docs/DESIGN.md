# Wave Music: design note

This note covers how Wave keeps up to 20 devices in sync, how the server sends audio to all of them without one device affecting another, how quality tiers adapt, what we measured, and the known limits.

## 1. Data path

```
 Chrome tab ──getDisplayMedia──► AudioContext(48 kHz) ─► GainNode (global volume)
                                     └─► AudioWorklet "wave-capture": 960-frame Int16 stereo blocks
 Host page: timestamp (server clock) + seq ─► binary frame (Tier A) ─► ws://localhost/ws
 Server: parse/validate once ─► build Tier B (downmix) and Tier C (decimate) once
         └─► same Buffer object to every client on that tier (bounded per-client queues)
 Clients: clock sync ─► jitter buffer ─► schedule at playAt on the local audio clock
```

### Wire format

`[u8 type][u8 tier][u32 seq][f64 hostCaptureTimeMs][u16 channels][u32 sampleRate][payload]`, little-endian, 20-byte header, payload Int16 interleaved PCM, 20 ms per frame. `type 2` (Opus) is reserved (see §6). Control messages are JSON, at most 8 KB, and only these types are accepted: `hello, welcome, clock_ping/clock_pong, device_list, set_volume, set_mute, set_delay, set_latency, set_tier, set_global_tier, kick, resync, rename, forget_device, stream_state, stats, calibration, bye, room_full, error`.

### Timestamps

The host page stamps each block as `anchor + index × 20 ms`. The audio clock is the reference, so timestamps are perfectly regular. The anchor is taken from the server clock (the host syncs with the server like any client) when capture starts. Every 2 s the host looks at the smallest lag between "server now" and the timestamp. If that lag drifts away from its starting value (sound-card clock vs system clock), the anchor slews by at most 2 ms per window. A stall of more than 1.5 s starts a fresh timeline. Sequence numbers come from time (`floor(t/20 ms)`), so they keep increasing across capture restarts and page reloads.

## 2. Synchronization

**Global playout rule.** Every device plays sample *n* at

```
playAt = hostCaptureTime + targetLatency + userDelay      (server clock)
```

Then it converts that instant into its own audio-output clock, minus the output latency.

**Clock offset (NTP-style).** `offset = ((t1 − t0) + (t2 − t3)) / 2`. Each client sends 8 quick pings (40 to 70 ms apart), then one every 3 to 5 s with a random phase, so 20 clients never ping in the same instant. The estimate is the **median offset of the lowest-RTT third** of the last 24 samples: low RTT means little queueing, and so little asymmetry. It is then low-pass filtered (α = 0.15). One outlier can't move it. A real clock step (server restart) needs 3 votes in a row and then re-seeds. After every reconnect the estimator starts again from scratch. Tests: `test/clock.test.js` (< 2 ms error on a quiet LAN, < 5 ms with 20 % 40 ms spikes).

**Server clock → audio clock (web).**
`getOutputTimestamp()` gives `(contextTime, performanceTime)` for the sample *at the speaker*, so the mapping already includes output latency. Where that isn't available, Wave uses `currentTime − outputLatency` (or `baseLatency`). The mapping is smoothed, and a jump larger than 25 ms resets it (for example a device change).

**Scheduling (web, works on plain HTTP).** No AudioWorklet or WebCodecs is needed. Each 20 ms frame becomes an `AudioBufferSourceNode.start(when)` on a sample-continuous cursor. A frame is scheduled once it falls within 220 ms of now, both from a 25 ms timer and as each frame arrives (background tabs throttle timers).

**Drift control.** The error is `cursor − ideal` (ms). It is smoothed (α = 0.2), with a 1 ms dead band, then `rate = 1 + 0.0004·err`, clamped to ±0.4 % and slew-limited to 0.1 % per frame. It is applied as `playbackRate` (web) or as fractional-step linear interpolation (native). A 300 ppm clock difference locks to < 3 ms. Errors over 40 ms trigger a **hard resync**: future sources are stopped and their frames go back into the jitter buffer (`unpop`), then the timeline restarts with a 4 ms fade. Nothing is lost when the delay or latency changes. Tests: `test/drift.test.js`.

**Jitter buffer.** Frames are kept in a map by seq. They come out in order once they are within the horizon. Late frames are dropped. A missing frame becomes a silence slot once a later frame is due. A hole longer than 50 frames (host paused) counts as a discontinuity, not as thousands of losses. A large backwards seq jump resets the buffer (host restarted). A frame with the same seq on a different tier is kept as `xfadeFrom` for the tier crossfade. Tests: `test/jitter.test.js`.

**Native engines (Android/iOS).** These use the same rule with real-time code. A producer thread converts frames to 48 kHz stereo float (24 kHz → 48 kHz by 2× linear interpolation) into a preallocated pool. The audio callback works out, for every output sample, the server time at which it reaches the speaker:

```
realtime + offset + outputLatency
```

`outputLatency` comes from Oboe `calculateLatencyMillis()` (AAudio timestamps) on Android, or from `AVAudioSession.outputLatency + ioBufferDuration` on iOS. The callback compares that time with the read head, outputs exact sample counts of silence when it is early, jumps forward when it is more than 40 ms late, and resamples ±0.4 % in between. Android hands frames over through a lock-free SPSC queue. iOS uses `os_unfair_lock_trylock` in the render block and outputs silence rather than block. Route changes re-measure latency and resync.

**Calibration.** The host replaces the music with a 1.5 kHz click at every whole server second. Each device should play it at `k·1000 + latency + delay`. The device takes the median of 8 tap errors and subtracts it from its delay. Human tap bias is about the same on every device, so the devices line up with each other.

## 3. Fan-out architecture (why one bad client can't hurt the rest)

- **Encode once per tier.** The host sends Tier A only. For each frame the server downmixes to mono once (B) and decimates to 24 kHz once (C: 31-tap Blackman-windowed sinc, with state kept across frames so there are no clicks at frame boundaries). Each tier buffer is allocated once and the **same `Buffer` object** is passed to `ws.send` for every client on that tier. `ws` doesn't copy unmasked server frames, so the fan-out is zero-copy. B and C are built only if some client needs them.
- **Per-client bounded queue** (`server/sendqueue.js`, a ring of 10 frames = 200 ms). The broadcast loop only pushes. Each client is flushed while `ws.bufferedAmount` is under 6 frames' worth. When a client's queue is full, its **oldest** frame is dropped and counted. A socket `drain` event flushes right away. Nothing waits on a slow socket.
- **Containment.** A client with ≥ 5 server-side drops per second is downgraded a tier even if its own stats never arrive (a frozen client sends none). A client that stops reading also stops answering pings and is **terminated after 5 s** (ws ping every 1.5 s, any traffic counts as alive), which frees its queue.
- **No compression** (`perMessageDeflate: false`): deflate costs CPU per client and stops the buffer being shared. **TCP_NODELAY** is set on every socket.
- **Join/leave doesn't disturb anyone.** A new client simply starts receiving from the next frame, pre-buffers to its playout time and syncs its clock in about 0.5 s. Leaving removes it from the map. The broadcast loop iterates a `Map`, so membership changes are O(1) and don't stall it.
- **Admission control.** `--max-clients` (default 20) sends a `room_full` message and closes with code 4001.
- **Per-frame work** is O(clients): one header write per extra tier, one `ws.send` per client. Measured fan-out time: about 0.5 ms per frame for 20 clients on a 2018 laptop core.

Worker threads or the `cluster` module were **not** needed: at 20 clients on Tier A the server averages 9 % of one core (below). They would only add copies between threads.

## 4. Tier logic

`web/shared/tiers.js` runs on the server for each client, about once per second, from the client's stats plus its server-side drops:

| Class | Condition |
|--|--|
| severe | drop rate > 20 % → downgrade now |
| bad | drop rate > 2 %, or any underrun, or buffer < 40 % of target, or RTT > 250 ms |
| good | no drops, buffer ≥ 70 % of target, RTT < 120 ms |

- Downgrade after 2 bad reports in a row (or 1 severe), at most once per 4 s.
- Upgrade after `upgradeAfter` of continuous good reports (15 s to start with), and only if `canAfford()` says the planned total stays under 80 % of the network budget.
- **Flap guard:** a downgrade within 30 s of an upgrade doubles `upgradeAfter` (up to 240 s). Long stability halves it again. In the test, a link alternating good/bad every 20 s causes ≤ 6 changes in 10 minutes.
- New clients start at A when there are fewer than 8 devices and A fits in 60 % of the budget, otherwise at B or C.
- **Overrides:** a per-device force beats a global force, which beats auto.
- **Seamless switch:** on a change the server sends the *old* tier's version of the next frame followed by the *new* one (same seq). The client plays both at the same start time and crossfades over the full 20 ms (old fades out, new fades in). The timeline stays the same.

**Capacity budget.** The budget is `--uplink-mbps` if given, else a *measured* value, else 40 Mbps. Measuring: when at least 2 of at least 3 clients struggle in the same second while the server sends more than 3 Mbps, that throughput (×1.05) becomes the learned limit. It rises again after 30 s of clean running above 90 % of it. The panel warns at 75 % and 90 % load, and near the client limits of known hotspot subnets (192.168.137.x Windows, 172.20.10.x iPhone, 192.168.43/49.x Android).

## 5. Measured capacity

Host: Intel i5-8350U (2018 ultrabook, 4C/8T, 1.7 GHz base), Node 22, Linux. Server in its own process. Virtual clients over simulated links (5 ms one-way, spiky jitter, optional loss). `npm run loadtest`:

| Clients | Link | Tiers | Skew p99 | Drops | Server CPU avg / max | RSS | Out |
|--:|--|--|--:|--:|--:|--:|--:|
| 5  | 5 ms ± 10 ms | auto (all A) | 2.9 ms | 0.00 % | 5.4 % / 14 % | 76 MB | 7.7 Mbps |
| 10 | 5 ms ± 15 ms, 0.1 % loss | auto | 3.4 ms | 0.17 %* | 8.5 % / 21 % | 77 MB | 14.5 Mbps |
| 20 | 5 ms ± 15 ms, 0.1 % loss | auto (A/B mix) | 3.6 ms | 0.23 %* | 12.5 % / 30 % | 80 MB | 21.7 Mbps |
| 20 | 5 ms ± 15 ms | forced A | 3.9 ms | 0.00 % | 9.1 % / 23 % | 77 MB | 30.9 Mbps |

\*The drops are the injected 0.1 % simulated loss, plus the gaps it causes.

CPU is "% of one core". Note that forced-A uses *less* CPU than auto, because no B/C conversion is needed.

**Chaos** (`npm run chaos`, 30 s): 8 stable clients, 5 clients joining and leaving every 2 to 4 s (44 cycles), one client reading at 200 kbps, one client that stops reading. Results: stable clients 0 drops, skew p99 2.3 ms. The throttled client was moved to Tier C. The frozen client was cut off by heartbeat. Server CPU averaged 11.7 %.

A real browser was also checked: headless Chrome joined as a web client against a streaming host, reported "In sync" with −0.4 ms smoothed sync error and a 395 ms buffer at a 400 ms target, then followed live latency (400 → 600 ms), delay (+120 ms) and tier (A → C) changes with no underruns.

**What the load test does and doesn't show.** Skew here is the spread of the *scheduled* start times of the same frame across clients. That is the clock-sync + jitter-buffer error. The ~3 ms comes from the deliberately asymmetric simulated jitter. It doesn't include DAC/Bluetooth latency errors (handled by output-latency compensation and calibration). It also doesn't model Wi-Fi airtime contention, which on real networks is the actual limit: use the capacity panel and tiers for that.

## 6. Known limits and decisions

- **Why Tier C is PCM, not Opus.** Web clients on plain `http://` LAN addresses are not a secure context, so WebCodecs (the only built-in Opus decoder for raw frames) isn't available. A WASM decoder would add size and CPU on low-end phones. 24 kHz mono PCM (394 kbps) is decodable everywhere and still a quarter of Tier A. Frame `type 2` is reserved for Opus, so a future Tier D (Opus 64 to 128 kbps, for native apps and HTTPS clients) can be added without a protocol change.
- **Host capture** needs desktop Chrome or Edge (`getDisplayMedia` with audio). macOS can only share tab audio, not system audio.
- **Background web playback** depends on the browser: mobile browsers may pause pages with the screen off. The native apps don't have this problem.
- **iOS web** respects the ring/silent switch unless media is playing. Wave plays a silent `<audio>` loop during Join and sets `navigator.audioSession.type = 'playback'` where supported.
- **Output latency reporting** varies by device and Bluetooth stack. Wave compensates for what the OS reports. Calibration and per-device delay cover the rest.
- **Single host** per server. A second host dashboard takes over and the first one is told so.
- **The host dashboard must be opened from localhost** (or with `--allow-remote-host` and the room PIN), because capture needs a secure context and the host has full control of the room.
- **Mobile code** was written against Flutter 3.29+, Oboe 1.9 and iOS 13+. The C++ engine was compiled and its timeline logic tested on the dev machine against Oboe API stubs. The Dart, Kotlin and Swift layers need a device build (`mobile/setup.sh`) before use.
