#include "wave_engine.h"

#include <android/log.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <ctime>

#define LOG_TAG "WaveEngine"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)

namespace wave {

namespace {
constexpr double kHardMs = 40.0;        // beyond this, jump instead of slewing
constexpr int kFade = 192;              // 4 ms fade after any discontinuity
constexpr double kMaxRate = 0.004;      // +/-0.4 % resampling cap
constexpr double kKp = 0.0004;          // rate per ms of error
constexpr double kDeadbandMs = 1.0;
constexpr double kMsPerSample = 1000.0 / kRate;

inline uint16_t rd16(const uint8_t* p) { return uint16_t(p[0] | (p[1] << 8)); }
inline uint32_t rd32(const uint8_t* p) { return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24); }
inline double rdf64(const uint8_t* p) { double d; std::memcpy(&d, p, 8); return d; }  // device is little-endian
inline int16_t rds16(const uint8_t* p) { return int16_t(p[0] | (p[1] << 8)); }
template <typename T> inline T clampv(T v, T lo, T hi) { return v < lo ? lo : v > hi ? hi : v; }
}  // namespace

// Producer-owned spare slots (late/duplicate frames return here, because the
// SPSC free_ queue may only be pushed by the audio callback).
static std::vector<int> gLocalFree;

Engine::Engine() : pool_(new Frame[kPoolSize]) {
  for (int i = 0; i < kPoolSize; i++) free_.push(i);
  gLocalFree.reserve(kPoolSize);
}

Engine::~Engine() { stop(); }

double Engine::realtimeMs() {
  timespec ts{};
  clock_gettime(CLOCK_REALTIME, &ts);  // same clock as Dart's DateTime.now()
  return double(ts.tv_sec) * 1000.0 + double(ts.tv_nsec) / 1e6;
}

bool Engine::openStream() {
  std::lock_guard<std::mutex> g(streamLock_);
  if (stream_) {
    stream_->close();
    stream_.reset();
  }
  oboe::AudioStreamBuilder b;
  b.setDirection(oboe::Direction::Output)
      ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
      ->setSharingMode(oboe::SharingMode::Exclusive)
      ->setFormat(oboe::AudioFormat::Float)
      ->setChannelCount(oboe::ChannelCount::Stereo)
      ->setSampleRate(kRate)
      ->setSampleRateConversionQuality(oboe::SampleRateConversionQuality::Medium)
      ->setUsage(oboe::Usage::Media)
      ->setContentType(oboe::ContentType::Music)
      ->setDataCallback(this)
      ->setErrorCallback(this);
  oboe::Result r = b.openStream(stream_);
  if (r != oboe::Result::OK) {
    LOGW("openStream failed: %s", oboe::convertToText(r));
    return false;
  }
  // Two bursts of buffering: low latency but tolerant of scheduling hiccups.
  stream_->setBufferSizeInFrames(stream_->getFramesPerBurst() * 2);
  r = stream_->requestStart();
  if (r != oboe::Result::OK) {
    LOGW("requestStart failed: %s", oboe::convertToText(r));
    return false;
  }
  LOGI("stream open: %d Hz, %d ch, burst %d, api %d", stream_->getSampleRate(), stream_->getChannelCount(),
       stream_->getFramesPerBurst(), int(stream_->getAudioApi()));
  resyncRequested_.store(true);
  return true;
}

bool Engine::start() {
  if (running_.exchange(true)) return true;
  bool ok = openStream();
  monitor_ = std::thread([this] { monitorLoop(); });
  return ok;
}

void Engine::stop() {
  if (!running_.exchange(false)) return;
  if (monitor_.joinable()) monitor_.join();
  std::lock_guard<std::mutex> g(streamLock_);
  if (stream_) {
    stream_->requestStop();
    stream_->close();
    stream_.reset();
  }
  // Return every frame to the pool for the next session.
  int idx;
  while (ready_.pop(idx)) free_.push(idx);
  for (auto& kv : reorder_) gLocalFree.push_back(kv.second);
  reorder_.clear();
  if (cur_ >= 0) { free_.push(cur_); cur_ = -1; }
  haveNext_ = false;
  clockReady_.store(false);
}

void Engine::monitorLoop() {
  int tick = 0;
  while (running_.load()) {
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    if (reopen_.exchange(false)) {
      LOGI("audio route changed: reopening stream");
      openStream();
    }
    if (++tick % 5 == 0) {
      std::lock_guard<std::mutex> g(streamLock_);
      if (stream_) {
        // Uses AAudio/OpenSL timestamps: frames written vs frames presented.
        auto lat = stream_->calculateLatencyMillis();
        if (lat) outLatencyMs_.store(lat.value());
      }
    }
  }
}

void Engine::onErrorAfterClose(oboe::AudioStream*, oboe::Result error) {
  LOGW("stream closed: %s", oboe::convertToText(error));
  if (running_.load()) reopen_.store(true);  // headphones/Bluetooth change: reopen on the new device
}

void Engine::releaseFrame(int idx) { free_.push(idx); }

bool Engine::enqueue(const uint8_t* d, size_t len) {
  if (len < size_t(kHeader)) return false;
  const uint8_t type = d[0];
  const uint32_t seq = rd32(d + 2);
  const double capture = rdf64(d + 6);
  const int ch = rd16(d + 14);
  const uint32_t rate = rd32(d + 16);
  const size_t payload = len - kHeader;
  if (type != 1 || (ch != 1 && ch != 2) || !std::isfinite(capture) || capture < 0) return false;
  if (rate != 48000 && rate != 24000) return false;
  if (payload == 0 || payload % size_t(2 * ch) != 0) return false;
  const int nIn = int(payload / size_t(2 * ch));
  const int nOut = rate == 24000 ? nIn * 2 : nIn;
  if (nOut > kMaxSamples) return false;
  framesReceived_.fetch_add(1);

  // Late or duplicate? (TCP keeps order, so this is rare.)
  if (haveNext_ && seq < nextSeq_) {
    if (seq + 1000 < nextSeq_) {
      haveNext_ = false;  // host restarted the stream
    } else {
      dropped_.fetch_add(1);
      return false;
    }
  }

  int idx;
  if (!gLocalFree.empty()) {
    idx = gLocalFree.back();
    gLocalFree.pop_back();
  } else if (!free_.pop(idx)) {
    dropped_.fetch_add(1);  // 3 s already queued: the callback is not consuming
    return false;
  }
  Frame& f = pool_[idx];
  f.seq = seq;
  f.captureMs = capture;
  f.n = nOut;
  const uint8_t* p = d + kHeader;
  const bool contiguous = seq == lastSeq_ + 1;
  float pl = contiguous ? lastL_ : 0.f, pr = contiguous ? lastR_ : 0.f;
  for (int i = 0; i < nIn; i++) {
    float l = rds16(p + (i * ch) * 2) / 32768.f;
    float r = ch == 2 ? rds16(p + (i * ch + 1) * 2) / 32768.f : l;
    if (rate == 24000) {
      if (i == 0 && !contiguous) { pl = l; pr = r; }
      // 2x linear upsample (half-sample delay, identical for every frame).
      f.pcm[4 * i] = 0.5f * (pl + l);
      f.pcm[4 * i + 1] = 0.5f * (pr + r);
      f.pcm[4 * i + 2] = l;
      f.pcm[4 * i + 3] = r;
      pl = l;
      pr = r;
    } else {
      f.pcm[2 * i] = l;
      f.pcm[2 * i + 1] = r;
    }
  }
  lastL_ = pl;
  lastR_ = pr;
  lastSeq_ = seq;

  reorder_[seq] = idx;
  if (!haveNext_) { nextSeq_ = seq; haveNext_ = true; }
  flushReorder(0);
  lastPlayEndMs_.store(capture + nOut * kMsPerSample);
  return true;
}

void Engine::flushReorder(double) {
  for (;;) {
    auto it = reorder_.begin();
    if (it == reorder_.end()) return;
    // Over a WebSocket (TCP) a missing seq never arrives later: the server
    // dropped it. Skip straight to the next frame; the callback leaves the
    // matching silence on the timeline.
    if (it->first != nextSeq_) nextSeq_ = it->first;
    if (!ready_.push(it->second)) return;  // ready queue full: try next time
    reorder_.erase(it);
    nextSeq_++;
  }
}

oboe::DataCallbackResult Engine::onAudioReady(oboe::AudioStream* stream, void* audioData, int32_t numFrames) {
  float* out = static_cast<float*>(audioData);
  const int ch = stream->getChannelCount();
  if (!clockReady_.load(std::memory_order_relaxed)) {
    std::fill(out, out + numFrames * ch, 0.f);
    return oboe::DataCallbackResult::Continue;
  }
  if (resyncRequested_.exchange(false)) {
    if (cur_ >= 0) { releaseFrame(cur_); cur_ = -1; }
    pos_ = 0;
    rate_ = 1;
    errSmooth_ = 0;
    fadeIn_ = kFade;
    started_ = false;
  }
  // Server time at which out[0] reaches the speaker.
  const double t0 = realtimeMs() + offsetMs_.load(std::memory_order_relaxed) + outLatencyMs_.load(std::memory_order_relaxed);
  const double shift = latencyMs_.load(std::memory_order_relaxed) + delayMs_.load(std::memory_order_relaxed);
  const float target = muted_.load(std::memory_order_relaxed) ? 0.f : volume_.load(std::memory_order_relaxed);
  bool rateUpdated = false;

  int i = 0;
  while (i < numFrames) {
    if (cur_ < 0) {
      int idx;
      if (!ready_.pop(idx)) {
        if (wasPlaying_) { underruns_.fetch_add(1); wasPlaying_ = false; fadeIn_ = kFade; }
        std::fill(out + i * ch, out + numFrames * ch, 0.f);
        break;
      }
      cur_ = idx;
      started_ = false;
    }
    Frame& f = pool_[cur_];
    const double tSample = t0 + i * kMsPerSample;
    const double head = f.captureMs + shift + pos_ * kMsPerSample;
    const double err = tSample - head;  // > 0: we are late

    if (err > kHardMs) {
      // Far behind (stall, delay decreased): jump forward on the timeline.
      pos_ += err / kMsPerSample;
      if (pos_ >= f.n) { pos_ -= f.n; releaseFrame(cur_); cur_ = -1; dropped_.fetch_add(1); }
      fadeIn_ = kFade; errSmooth_ = 0; rate_ = 1;
      continue;
    }
    if ((!started_ && err < -kMsPerSample) || err < -kHardMs) {
      // Too early: this frame's slot has not come yet (gap, start, delay increased).
      const int sil = std::min(numFrames - i, int(std::ceil(-err / kMsPerSample)));
      std::fill(out + i * ch, out + (i + sil) * ch, 0.f);
      i += sil;
      if (started_) { pos_ = 0; started_ = false; }  // delay jumped up mid-frame: restart this frame later
      fadeIn_ = kFade;
      continue;
    }
    if (!rateUpdated) {
      errSmooth_ += 0.2 * (err - errSmooth_);
      const double e = std::fabs(errSmooth_) <= kDeadbandMs ? 0 : errSmooth_ - std::copysign(kDeadbandMs, errSmooth_);
      const double want = 1.0 + clampv(kKp * e, -kMaxRate, kMaxRate);
      rate_ += clampv(want - rate_, -kMaxRate / 4, kMaxRate / 4);
      syncErr_.store(errSmooth_, std::memory_order_relaxed);
      rateOut_.store(rate_, std::memory_order_relaxed);
      rateUpdated = true;
    }
    const int ip = int(pos_);
    const float fr = float(pos_ - ip);
    const float l0 = f.pcm[2 * ip], r0 = f.pcm[2 * ip + 1];
    float l1 = l0, r1 = r0;
    if (ip + 1 < f.n) { l1 = f.pcm[2 * ip + 2]; r1 = f.pcm[2 * ip + 3]; }
    gain_ += (target - gain_) * 0.002f;
    float g = gain_;
    if (fadeIn_ > 0) { g *= 1.f - float(fadeIn_) / kFade; fadeIn_--; }
    out[i * ch] = (l0 + (l1 - l0) * fr) * g;
    if (ch > 1) out[i * ch + 1] = (r0 + (r1 - r0) * fr) * g;
    for (int c = 2; c < ch; c++) out[i * ch + c] = 0.f;
    started_ = true;
    wasPlaying_ = true;
    pos_ += rate_;
    if (pos_ >= f.n) { pos_ -= f.n; releaseFrame(cur_); cur_ = -1; }
    i++;
  }
  playing_.store(wasPlaying_, std::memory_order_relaxed);
  return oboe::DataCallbackResult::Continue;
}

Stats Engine::stats() const {
  const double nowServer = realtimeMs() + offsetMs_.load();
  const double end = lastPlayEndMs_.load() + latencyMs_.load() + delayMs_.load();
  return Stats{
      std::max(0.0, end - nowServer),
      dropped_.load(),
      underruns_.load(),
      outLatencyMs_.load(),
      syncErr_.load(),
      rateOut_.load(),
      framesReceived_.load(),
      playing_.load(),
  };
}

}  // namespace wave
