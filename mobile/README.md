# Wave Mobile (Android + iOS)

A Flutter UI on top of native audio engines: Kotlin + C++ **Oboe** on Android, Swift + **AVAudioEngine** on iOS. It plays in the background with the screen off and keeps sync tighter than a browser can.

```
lib/
  main.dart                    app + routes (Discover, Connected, Calibration, Settings, About)
  src/session.dart             background isolate: WebSocket, clock sync, frame validation -> native engine
  src/audio_engine.dart        AudioEngine interface (start/stop/enqueue/setVolume/setDelay/getOutputLatencyMs/getStats)
  src/clock.dart, protocol.dart  ports of web/shared
  src/discovery.dart           mDNS _wavemusic._tcp
  src/wave_controller.dart     UI state
android/app/src/main/
  cpp/                         wave_engine.{h,cpp} (Oboe, lock-free SPSC, drift resampler), jni_bridge.cpp
  kotlin/com/wavemusic/app/    WaveAudioPlugin (channels, audio focus, routes), PlaybackService (foreground
                               mediaPlayback, partial wake lock, WIFI_MODE_FULL_LOW_LATENCY lock, Leave/Mute actions)
ios/Runner/
  AppDelegate.swift            channels + WaveAudioEngine (AVAudioSourceNode, interruptions, route changes, Now Playing)
  Info.plist                   UIBackgroundModes audio, NSLocalNetworkUsageDescription, NSBonjourServices
```

## Build

Needs Flutter 3.29 or newer (its templates use the Gradle Kotlin DSL that `android/app/build.gradle.kts` relies on), Android Studio with the NDK, and Xcode 15+ (for iOS).

```bash
cd mobile
./setup.sh            # runs `flutter create` for the boilerplate (it keeps our files), then pub get
flutter run --release # Android device with USB debugging
# iOS: cd ios && pod install && open Runner.xcworkspace, set the signing team, then flutter run --release
```

App id / bundle id: `com.wavemusic.app` on both platforms (`setup.sh` patches the iOS bundle id that `flutter create` generates).

## How it works

1. **Discover** finds hosts by mDNS. You can also scan the QR code from the dashboard or type `IP:3000`.
2. A background **isolate** opens `ws://host:3000/ws` and syncs the clock (8 quick rounds, then every 3 to 5 s). It validates each frame header and passes the bytes to the native engine over a binary channel that runs on a native background task queue. The UI thread never handles audio.
3. The native engine converts each frame to 48 kHz stereo float and places it at `capture + latency + delay` on the server clock. It compensates the measured output latency (Oboe timestamps on Android, `AVAudioSession.outputLatency + ioBufferDuration` on iOS) and resamples by ±0.4 % at most to stay locked. A Bluetooth, wired or speaker change re-measures and resyncs.

## Background playback

- **Android:** foreground service of type `mediaPlayback` with a notification (Mute / Leave), a partial wake lock, a `WIFI_MODE_FULL_LOW_LATENCY` Wi-Fi lock, and audio focus (a call silences playback but keeps the timeline). Use Settings → *Keep playing in the background* to request the battery-optimisation exemption. OEM battery killers:
  - **Xiaomi / Redmi / POCO (MIUI/HyperOS):** Settings → Apps → Wave Music → Autostart **on**, Battery saver **No restrictions**; lock the app in Recents.
  - **Oppo / Realme / OnePlus (ColorOS/OxygenOS):** App info → Battery → Allow background activity; turn off "Optimise battery use"; lock in Recents.
  - **Vivo / iQOO (Funtouch/OriginOS):** Battery → Background power consumption → Allow high background power usage.
  - **Samsung (One UI):** Settings → Battery → Background usage limits → **Never sleeping apps** → add Wave Music.
  - More detail per model: dontkillmyapp.com
- **iOS:** `UIBackgroundModes = audio` and a `.playback` session. Interruptions (calls, Siri) restart the engine and resync when they end. Now Playing shows the status and play/pause toggles mute. The first connection triggers the **Local Network** permission prompt, which must be allowed.

## Notes

- Tier C is 24 kHz mono PCM, so the apps don't need an Opus decoder yet. Frame type 2 is reserved for Opus (see docs/DESIGN.md §6).
- Swiping the app away from Recents stops playback. The service notices, leaves the room and removes the notification.
