// Wave Music iOS host: Flutter app delegate + native audio engine.
//
// Everything native lives in this one file on purpose: `flutter create` keeps
// an existing AppDelegate.swift, and the generated Xcode project already
// compiles it, so no project edits are needed.
//
// Engine design mirrors Android (see android/app/src/main/cpp/wave_engine.cpp):
//  - frames arrive on a Flutter background task queue, are converted to
//    48 kHz stereo float and appended to a preallocated frame pool;
//  - an AVAudioSourceNode render block places each frame on the shared
//    timeline (playAt = capture + latency + delay, server clock), compensates
//    AVAudioSession.outputLatency + ioBufferDuration, and corrects drift with
//    +/-0.4 % linear-interpolation resampling;
//  - the render block never blocks: it only try-locks, and plays silence for
//    one buffer if the producer holds the lock.

import AVFoundation
import Flutter
import MediaPlayer
import os
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate {
  private var plugin: WaveAudioPlugin?

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    GeneratedPluginRegistrant.register(with: self)
    if let registrar = self.registrar(forPlugin: "WaveAudioPlugin") {
      plugin = WaveAudioPlugin(messenger: registrar.messenger())
    }
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}

// MARK: - Flutter channels

final class WaveAudioPlugin: NSObject, FlutterStreamHandler {
  private let engine = WaveAudioEngine()
  private var events: FlutterEventSink?
  private let frames: FlutterBasicMessageChannel
  private let audio: FlutterMethodChannel
  private let platform: FlutterMethodChannel
  private let eventChannel: FlutterEventChannel

  init(messenger: FlutterBinaryMessenger) {
    let queue = messenger.makeBackgroundTaskQueue?()
    frames = FlutterBasicMessageChannel(name: "wave/frames", binaryMessenger: messenger, codec: FlutterBinaryCodec.sharedInstance(), taskQueue: queue)
    audio = FlutterMethodChannel(name: "wave/audio", binaryMessenger: messenger, codec: FlutterStandardMethodCodec.sharedInstance(), taskQueue: queue)
    platform = FlutterMethodChannel(name: "wave/platform", binaryMessenger: messenger)
    eventChannel = FlutterEventChannel(name: "wave/events", binaryMessenger: messenger)
    super.init()

    frames.setMessageHandler { [weak self] message, reply in
      if let data = message as? Data { self?.engine.enqueue(data) }
      reply(nil)
    }
    audio.setMethodCallHandler { [weak self] call, result in
      guard let self = self else { return }
      let e = self.engine
      switch call.method {
      case "start": result(e.start())
      case "stop": e.stop(); result(nil)
      case "setVolume": e.volume = Float((call.arguments as? NSNumber)?.doubleValue ?? 1); result(nil)
      case "setMuted": e.muted = (call.arguments as? Bool) ?? false; result(nil)
      case "setDelay": e.delayMs = (call.arguments as? NSNumber)?.doubleValue ?? 0; result(nil)
      case "setLatency": e.latencyMs = (call.arguments as? NSNumber)?.doubleValue ?? 400; result(nil)
      case "setClockOffset": e.setClockOffset((call.arguments as? NSNumber)?.doubleValue ?? 0); result(nil)
      case "resync": e.resync(); result(nil)
      case "getOutputLatencyMs": result(e.outputLatencyMs)
      case "getStats": result(e.stats())
      default: result(FlutterMethodNotImplemented)
      }
    }
    platform.setMethodCallHandler { [weak self] call, result in
      switch call.method {
      case "startBackground":
        let args = call.arguments as? [String: Any]
        self?.engine.nowPlaying(title: args?["title"] as? String ?? "Wave Music", text: args?["text"] as? String ?? "")
        result(nil)
      case "updateNotification":
        let args = call.arguments as? [String: Any]
        self?.engine.nowPlaying(title: "Wave Music", text: args?["text"] as? String ?? "")
        result(nil)
      case "stopBackground":
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        result(nil)
      case "deviceModel": result(UIDevice.current.name)
      case "isBatteryExempt": result(true)
      case "requestBatteryExemption", "acquireMulticast", "releaseMulticast": result(nil)
      default: result(FlutterMethodNotImplemented)
      }
    }
    eventChannel.setStreamHandler(self)
    engine.onEvent = { [weak self] name in
      DispatchQueue.main.async { self?.events?(["event": name]) }
    }
  }

  func onListen(withArguments arguments: Any?, eventSink events: @escaping FlutterEventSink) -> FlutterError? {
    self.events = events
    return nil
  }

  func onCancel(withArguments arguments: Any?) -> FlutterError? {
    events = nil
    return nil
  }
}

// MARK: - Engine

final class WaveAudioEngine {
  static let rate = 48000.0
  static let maxSamples = 4800
  static let poolSize = 160
  private static let hardMs = 40.0
  private static let fadeLen = 192
  private static let maxRate = 0.004
  private static let kp = 0.0004
  private static let msPerSample = 1000.0 / rate

  private struct FrameInfo {
    var seq: UInt32 = 0
    var captureMs: Double = 0
    var n: Int = 0
  }

  // Frame pool: PCM in one preallocated block, metadata in a fixed array.
  private let pcm = UnsafeMutablePointer<Float>.allocate(capacity: poolSize * maxSamples * 2)
  private var info = [FrameInfo](repeating: FrameInfo(), count: poolSize)
  private var queue = [Int]()          // ready frame indices in play order (guarded by lock)
  private var freeList = [Int]()       // guarded by lock
  private let lock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)

  private var avEngine = AVAudioEngine()
  private var source: AVAudioSourceNode?
  private var running = false
  private var observers: [NSObjectProtocol] = []

  // settings (written from channel threads, read in render; word-sized, benign races)
  var volume: Float = 1
  var muted = false
  var delayMs: Double = 0
  var latencyMs: Double = 400
  private var offsetMs: Double = 0
  private var clockReady = false
  private(set) var outputLatencyMs: Double = 0
  private var resyncRequested = false
  var onEvent: ((String) -> Void)?

  // render state
  private var cur = -1
  private var pos = 0.0
  private var rateNow = 1.0
  private var errSmooth = 0.0
  private var gain: Float = 0
  private var fadeIn = 0
  private var started = false
  private var wasPlaying = false

  // producer state
  private var nextSeq: UInt32 = 0
  private var haveNext = false
  private var lastSeq: UInt32 = 0
  private var lastL: Float = 0
  private var lastR: Float = 0
  private var lastPlayEndMs = 0.0

  // stats
  private var dropped = 0
  private var underruns = 0
  private var framesReceived = 0

  init() {
    lock.initialize(to: os_unfair_lock())
    freeList = Array(0..<WaveAudioEngine.poolSize)
    queue.reserveCapacity(WaveAudioEngine.poolSize)
  }

  deinit {
    pcm.deallocate()
    lock.deallocate()
  }

  static func realtimeMs() -> Double {
    // Same clock as Dart's DateTime.now() (gettimeofday).
    var tv = timeval()
    gettimeofday(&tv, nil)
    return Double(tv.tv_sec) * 1000.0 + Double(tv.tv_usec) / 1000.0
  }

  // MARK: lifecycle

  func start() -> Bool {
    if running { return true }
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playback, mode: .default, options: [])
      try session.setPreferredSampleRate(WaveAudioEngine.rate)
      try session.setPreferredIOBufferDuration(0.01)
      try session.setActive(true)
    } catch {
      NSLog("Wave: audio session error \(error)")
    }
    observeSession()
    let ok = buildAndStart()
    running = ok
    UIApplication.shared.beginReceivingRemoteControlEvents()
    setupRemoteCommands()
    return ok
  }

  private func buildAndStart() -> Bool {
    avEngine.stop()
    if let s = source { avEngine.detach(s) }
    avEngine = AVAudioEngine()
    let format = AVAudioFormat(standardFormatWithSampleRate: WaveAudioEngine.rate, channels: 2)!
    let node = AVAudioSourceNode(format: format) { [unowned self] _, _, frameCount, abl -> OSStatus in
      self.render(Int(frameCount), UnsafeMutableAudioBufferListPointer(abl))
      return noErr
    }
    source = node
    avEngine.attach(node)
    avEngine.connect(node, to: avEngine.mainMixerNode, format: format)
    updateLatency()
    do {
      try avEngine.start()
      resyncRequested = true
      return true
    } catch {
      NSLog("Wave: engine start failed \(error)")
      return false
    }
  }

  func stop() {
    running = false
    avEngine.stop()
    for o in observers { NotificationCenter.default.removeObserver(o) }
    observers.removeAll()
    os_unfair_lock_lock(lock)
    freeList = Array(0..<WaveAudioEngine.poolSize)
    queue.removeAll(keepingCapacity: true)
    cur = -1
    haveNext = false
    os_unfair_lock_unlock(lock)
    clockReady = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  func setClockOffset(_ ms: Double) {
    offsetMs = ms
    clockReady = true
  }

  func resync() {
    resyncRequested = true
    updateLatency()
  }

  private func updateLatency() {
    let s = AVAudioSession.sharedInstance()
    outputLatencyMs = (s.outputLatency + s.ioBufferDuration) * 1000.0
  }

  // MARK: session events (interruptions, route changes)

  private func observeSession() {
    let nc = NotificationCenter.default
    let s = AVAudioSession.sharedInstance()
    observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: s, queue: .main) { [weak self] n in
      guard let self = self, let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
      if type == .began {
        self.onEvent?("interrupted")
      } else {
        try? AVAudioSession.sharedInstance().setActive(true)
        if self.running { _ = self.buildAndStart() }
        self.onEvent?("routeChanged")
      }
    })
    observers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: s, queue: .main) { [weak self] _ in
      // Bluetooth/AirPlay/wired changes alter output latency: re-measure and resync.
      self?.updateLatency()
      self?.resyncRequested = true
      self?.onEvent?("routeChanged")
    })
    observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] _ in
      guard let self = self, self.running else { return }
      _ = self.buildAndStart()
    })
    observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: s, queue: .main) { [weak self] _ in
      guard let self = self, self.running else { return }
      try? AVAudioSession.sharedInstance().setCategory(.playback)
      _ = self.buildAndStart()
    })
  }

  private func setupRemoteCommands() {
    let rc = MPRemoteCommandCenter.shared()
    rc.playCommand.isEnabled = true
    rc.pauseCommand.isEnabled = true
    rc.togglePlayPauseCommand.isEnabled = true
    rc.playCommand.addTarget { [weak self] _ in self?.onEvent?("toggleMute"); return .success }
    rc.pauseCommand.addTarget { [weak self] _ in self?.onEvent?("toggleMute"); return .success }
    rc.togglePlayPauseCommand.addTarget { [weak self] _ in self?.onEvent?("toggleMute"); return .success }
  }

  func nowPlaying(title: String, text: String) {
    DispatchQueue.main.async {
      var info: [String: Any] = [
        MPMediaItemPropertyTitle: title,
        MPMediaItemPropertyArtist: text,
        MPNowPlayingInfoPropertyIsLiveStream: true,
        MPNowPlayingInfoPropertyPlaybackRate: 1.0,
      ]
      if let img = UIImage(named: "AppIcon") {
        info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
      }
      MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }
  }

  // MARK: producer

  func enqueue(_ data: Data) {
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
      guard raw.count >= 20, let base = raw.baseAddress else { return }
      let type = raw[0]
      let seq = raw.loadUnaligned(fromByteOffset: 2, as: UInt32.self).littleEndian
      let capture = Double(bitPattern: raw.loadUnaligned(fromByteOffset: 6, as: UInt64.self).littleEndian)
      let ch = Int(raw.loadUnaligned(fromByteOffset: 14, as: UInt16.self).littleEndian)
      let rate = Int(raw.loadUnaligned(fromByteOffset: 16, as: UInt32.self).littleEndian)
      let payload = raw.count - 20
      guard type == 1, ch == 1 || ch == 2, rate == 48000 || rate == 24000, capture.isFinite, capture >= 0,
            payload > 0, payload % (2 * ch) == 0 else { return }
      let nIn = payload / (2 * ch)
      let nOut = rate == 24000 ? nIn * 2 : nIn
      guard nOut <= WaveAudioEngine.maxSamples else { return }
      framesReceived += 1

      os_unfair_lock_lock(lock)
      defer { os_unfair_lock_unlock(lock) }
      if haveNext && seq < nextSeq {
        if seq &+ 1000 < nextSeq { haveNext = false } else { dropped += 1; return }
      }
      guard let idx = freeList.popLast() else { dropped += 1; return }
      let dst = pcm + idx * WaveAudioEngine.maxSamples * 2
      let samples = (base + 20).assumingMemoryBound(to: Int16.self) // payload offset 20 is 2-byte aligned in Data from Flutter
      let contiguous = seq == lastSeq &+ 1
      var pl = contiguous ? lastL : 0, pr = contiguous ? lastR : 0
      for i in 0..<nIn {
        let l = Float(Int16(littleEndian: samples[i * ch])) / 32768
        let r = ch == 2 ? Float(Int16(littleEndian: samples[i * ch + 1])) / 32768 : l
        if rate == 24000 {
          if i == 0 && !contiguous { pl = l; pr = r }
          dst[4 * i] = 0.5 * (pl + l)
          dst[4 * i + 1] = 0.5 * (pr + r)
          dst[4 * i + 2] = l
          dst[4 * i + 3] = r
          pl = l; pr = r
        } else {
          dst[2 * i] = l
          dst[2 * i + 1] = r
        }
      }
      lastL = pl; lastR = pr; lastSeq = seq
      info[idx] = FrameInfo(seq: seq, captureMs: capture, n: nOut)
      // TCP keeps order; a missing seq was dropped by the server, so just append.
      queue.append(idx)
      nextSeq = seq &+ 1
      haveNext = true
      lastPlayEndMs = capture + Double(nOut) * WaveAudioEngine.msPerSample
    }
  }

  // MARK: render (real-time)

  private func render(_ frames: Int, _ abl: UnsafeMutableAudioBufferListPointer) {
    guard abl.count >= 2,
          let outL = abl[0].mData?.assumingMemoryBound(to: Float.self),
          let outR = abl[1].mData?.assumingMemoryBound(to: Float.self) else { return }
    // Never block the audio thread.
    guard clockReady, os_unfair_lock_trylock(lock) else {
      for i in 0..<frames { outL[i] = 0; outR[i] = 0 }
      return
    }
    defer { os_unfair_lock_unlock(lock) }
    if resyncRequested {
      resyncRequested = false
      if cur >= 0 { freeList.append(cur); cur = -1 }
      pos = 0; rateNow = 1; errSmooth = 0; fadeIn = WaveAudioEngine.fadeLen; started = false
    }
    let t0 = WaveAudioEngine.realtimeMs() + offsetMs + outputLatencyMs
    let shift = latencyMs + delayMs
    let target: Float = muted ? 0 : volume
    let ms = WaveAudioEngine.msPerSample
    var rateUpdated = false
    var i = 0
    while i < frames {
      if cur < 0 {
        if queue.isEmpty {
          if wasPlaying { underruns += 1; wasPlaying = false; fadeIn = WaveAudioEngine.fadeLen }
          while i < frames { outL[i] = 0; outR[i] = 0; i += 1 }
          break
        }
        cur = queue.removeFirst()
        started = false
      }
      let f = info[cur]
      let err = (t0 + Double(i) * ms) - (f.captureMs + shift + pos * ms) // > 0: late
      if err > WaveAudioEngine.hardMs {
        pos += err / ms
        if pos >= Double(f.n) { pos -= Double(f.n); freeList.append(cur); cur = -1; dropped += 1 }
        fadeIn = WaveAudioEngine.fadeLen; errSmooth = 0; rateNow = 1
        continue
      }
      if (!started && err < -ms) || err < -WaveAudioEngine.hardMs {
        let sil = min(frames - i, Int((-err / ms).rounded(.up)))
        for k in i..<(i + sil) { outL[k] = 0; outR[k] = 0 }
        i += sil
        if started { pos = 0; started = false }
        fadeIn = WaveAudioEngine.fadeLen
        continue
      }
      if !rateUpdated {
        errSmooth += 0.2 * (err - errSmooth)
        let e = abs(errSmooth) <= 1 ? 0 : errSmooth - (errSmooth > 0 ? 1 : -1)
        let want = 1 + max(-WaveAudioEngine.maxRate, min(WaveAudioEngine.maxRate, WaveAudioEngine.kp * e))
        rateNow += max(-WaveAudioEngine.maxRate / 4, min(WaveAudioEngine.maxRate / 4, want - rateNow))
        rateUpdated = true
      }
      let base = pcm + cur * WaveAudioEngine.maxSamples * 2
      let ip = Int(pos)
      let fr = Float(pos - Double(ip))
      let l0 = base[2 * ip], r0 = base[2 * ip + 1]
      let l1 = ip + 1 < f.n ? base[2 * ip + 2] : l0
      let r1 = ip + 1 < f.n ? base[2 * ip + 3] : r0
      gain += (target - gain) * 0.002
      var g = gain
      if fadeIn > 0 { g *= 1 - Float(fadeIn) / Float(WaveAudioEngine.fadeLen); fadeIn -= 1 }
      outL[i] = (l0 + (l1 - l0) * fr) * g
      outR[i] = (r0 + (r1 - r0) * fr) * g
      started = true
      wasPlaying = true
      pos += rateNow
      if pos >= Double(f.n) { pos -= Double(f.n); freeList.append(cur); cur = -1 }
      i += 1
    }
  }

  // MARK: stats

  func stats() -> [String: Any] {
    let nowServer = WaveAudioEngine.realtimeMs() + offsetMs
    return [
      "bufferMs": max(0, lastPlayEndMs + latencyMs + delayMs - nowServer),
      "droppedFrames": dropped,
      "underruns": underruns,
      "outputLatencyMs": outputLatencyMs,
      "syncErrorMs": errSmooth,
      "rate": rateNow,
      "framesReceived": framesReceived,
      "playing": wasPlaying,
    ]
  }
}
