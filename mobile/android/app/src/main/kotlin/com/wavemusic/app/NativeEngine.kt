package com.wavemusic.app

import java.nio.ByteBuffer

/** JNI entry points of libwave_engine.so (see src/main/cpp). */
object NativeEngine {
    init {
        System.loadLibrary("wave_engine")
    }

    @JvmStatic external fun nativeStart(): Boolean
    @JvmStatic external fun nativeStop()
    @JvmStatic external fun nativeEnqueue(buffer: ByteBuffer, length: Int): Boolean
    @JvmStatic external fun nativeSetClockOffset(ms: Double)
    @JvmStatic external fun nativeSetVolume(v: Float)
    @JvmStatic external fun nativeSetMuted(m: Boolean)
    @JvmStatic external fun nativeSetDelay(ms: Double)
    @JvmStatic external fun nativeSetLatency(ms: Double)
    @JvmStatic external fun nativeResync()
    @JvmStatic external fun nativeOutputLatencyMs(): Double
    @JvmStatic external fun nativeStats(out: DoubleArray)
}
