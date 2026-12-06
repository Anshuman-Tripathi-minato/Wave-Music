// JNI glue between com.wavemusic.app.NativeEngine (Kotlin) and wave::Engine.

#include <jni.h>

#include <memory>
#include <mutex>

#include "wave_engine.h"

namespace {
std::unique_ptr<wave::Engine> gEngine;
std::mutex gLock;

wave::Engine* engine() {
  std::lock_guard<std::mutex> g(gLock);
  if (!gEngine) gEngine = std::make_unique<wave::Engine>();
  return gEngine.get();
}
}  // namespace

extern "C" {

JNIEXPORT jboolean JNICALL Java_com_wavemusic_app_NativeEngine_nativeStart(JNIEnv*, jclass) {
  return engine()->start() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeStop(JNIEnv*, jclass) { engine()->stop(); }

/** Frames arrive as direct ByteBuffers from Flutter's binary codec: no copy. */
JNIEXPORT jboolean JNICALL Java_com_wavemusic_app_NativeEngine_nativeEnqueue(JNIEnv* env, jclass, jobject buffer, jint length) {
  auto* data = static_cast<const uint8_t*>(env->GetDirectBufferAddress(buffer));
  if (!data || length <= 0) return JNI_FALSE;
  return engine()->enqueue(data, size_t(length)) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeSetClockOffset(JNIEnv*, jclass, jdouble ms) { engine()->setClockOffset(ms); }
JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeSetVolume(JNIEnv*, jclass, jfloat v) { engine()->setVolume(v); }
JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeSetMuted(JNIEnv*, jclass, jboolean m) { engine()->setMuted(m == JNI_TRUE); }
JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeSetDelay(JNIEnv*, jclass, jdouble ms) { engine()->setDelay(ms); }
JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeSetLatency(JNIEnv*, jclass, jdouble ms) { engine()->setLatency(ms); }
JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeResync(JNIEnv*, jclass) { engine()->resync(); }
JNIEXPORT jdouble JNICALL Java_com_wavemusic_app_NativeEngine_nativeOutputLatencyMs(JNIEnv*, jclass) { return engine()->outputLatencyMs(); }

/** Stats packed as doubles: buffer, dropped, underruns, outLatency, syncErr, rate, framesReceived, playing. */
JNIEXPORT void JNICALL Java_com_wavemusic_app_NativeEngine_nativeStats(JNIEnv* env, jclass, jdoubleArray out) {
  if (env->GetArrayLength(out) < 8) return;
  wave::Stats s = engine()->stats();
  jdouble v[8] = {s.bufferMs, double(s.dropped), double(s.underruns), s.outputLatencyMs, s.syncErrorMs, s.rate,
                  double(s.framesReceived), s.playing ? 1.0 : 0.0};
  env->SetDoubleArrayRegion(out, 0, 8, v);
}

}  // extern "C"
