// Wave Music Android audio engine (Oboe).
//
// Threads:
//  - Producer (Flutter background task queue): enqueue() parses a frame,
//    converts it to 48 kHz stereo float, reorders by seq and pushes frame
//    indices into a lock-free SPSC queue.
//  - Audio callback (real-time): pops frames, places each one on the shared
//    timeline (playAt = capture + latency + delay, in server time), and
//    corrects drift with a tiny linear-interpolation resample (+/-0.4 %).
//    No locks, no allocation.
//  - Monitor: refreshes the measured output latency every 500 ms and reopens
//    the stream after a route change (Bluetooth/wired/speaker).
#pragma once

#include <oboe/Oboe.h>

#include <array>
#include <atomic>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

namespace wave {

constexpr int kRate = 48000;
constexpr int kMaxSamples = 4800;  // per channel, 100 ms at 48 kHz
constexpr int kPoolSize = 160;     // 3.2 s of 20 ms frames
constexpr int kHeader = 20;

struct Frame {
  uint32_t seq = 0;
  double captureMs = 0;
  int n = 0;  // samples per channel at 48 kHz
  float pcm[kMaxSamples * 2];
};

/** Single-producer single-consumer ring of ints. Lock-free, wait-free. */
template <size_t N>
class SpscQueue {
 public:
  bool push(int v) {
    size_t t = tail_.load(std::memory_order_relaxed);
    size_t next = (t + 1) % N;
    if (next == head_.load(std::memory_order_acquire)) return false;
    buf_[t] = v;
    tail_.store(next, std::memory_order_release);
    return true;
  }
  bool pop(int& v) {
    size_t h = head_.load(std::memory_order_relaxed);
    if (h == tail_.load(std::memory_order_acquire)) return false;
    v = buf_[h];
    head_.store((h + 1) % N, std::memory_order_release);
    return true;
  }
  bool empty() const { return head_.load(std::memory_order_acquire) == tail_.load(std::memory_order_acquire); }

 private:
  std::array<int, N> buf_{};
  std::atomic<size_t> head_{0};
  std::atomic<size_t> tail_{0};
};

struct Stats {
  double bufferMs;
  int64_t dropped;
  int64_t underruns;
  double outputLatencyMs;
  double syncErrorMs;
  double rate;
  int64_t framesReceived;
  bool playing;
};

class Engine : public oboe::AudioStreamDataCallback, public oboe::AudioStreamErrorCallback {
 public:
  Engine();
  ~Engine() override;

  bool start();
  void stop();
  bool enqueue(const uint8_t* data, size_t len);
  void setClockOffset(double serverMinusLocalMs) { offsetMs_.store(serverMinusLocalMs); clockReady_.store(true); }
  void setVolume(float v) { volume_.store(v); }
  void setMuted(bool m) { muted_.store(m); }
  void setDelay(double ms) { delayMs_.store(ms); }
  void setLatency(double ms) { latencyMs_.store(ms); }
  void resync() { resyncRequested_.store(true); }
  double outputLatencyMs() const { return outLatencyMs_.load(); }
  Stats stats() const;

  oboe::DataCallbackResult onAudioReady(oboe::AudioStream* stream, void* audioData, int32_t numFrames) override;
  void onErrorAfterClose(oboe::AudioStream* stream, oboe::Result error) override;

 private:
  bool openStream();
  void monitorLoop();
  void releaseFrame(int idx);
  void flushReorder(double nowServer);
  static double realtimeMs();

  std::shared_ptr<oboe::AudioStream> stream_;
  std::mutex streamLock_;
  std::unique_ptr<Frame[]> pool_;
  SpscQueue<kPoolSize + 1> free_;   // callback -> producer
  SpscQueue<kPoolSize + 1> ready_;  // producer -> callback
  std::map<uint32_t, int> reorder_; // producer only
  bool haveNext_ = false;
  uint32_t nextSeq_ = 0;
  // 24 kHz upsampler state (producer only)
  float lastL_ = 0, lastR_ = 0;
  uint32_t lastSeq_ = 0;

  // callback state
  int cur_ = -1;
  double pos_ = 0;  // fractional read position in cur_
  double rate_ = 1.0;
  double errSmooth_ = 0;
  float gain_ = 0;
  int fadeIn_ = 0;
  bool started_ = false;  // current frame has produced its first sample
  bool wasPlaying_ = false;

  std::atomic<double> offsetMs_{0};
  std::atomic<bool> clockReady_{false};
  std::atomic<float> volume_{1.0f};
  std::atomic<bool> muted_{false};
  std::atomic<double> delayMs_{0};
  std::atomic<double> latencyMs_{400};
  std::atomic<double> outLatencyMs_{0};
  std::atomic<bool> resyncRequested_{false};
  std::atomic<double> lastPlayEndMs_{0};
  std::atomic<double> syncErr_{0};
  std::atomic<double> rateOut_{1.0};
  std::atomic<int64_t> dropped_{0};
  std::atomic<int64_t> underruns_{0};
  std::atomic<int64_t> framesReceived_{0};
  std::atomic<bool> playing_{false};
  std::atomic<bool> running_{false};
  std::atomic<bool> reopen_{false};
  std::thread monitor_;
};

}  // namespace wave
