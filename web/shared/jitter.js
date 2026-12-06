// Jitter buffer: reorders frames by seq, drops late frames, reports gaps.
// Pure module (no audio APIs). The player pulls frames in sequence order when
// their playout time comes within its scheduling horizon.
//
// Frames are objects that carry at least { seq, tier, playAtMs, durationMs }.
// playAtMs is in the *server* clock domain (captureTime + latency + delay).

export class JitterBuffer {
  constructor({ maxFrames = 400, lateToleranceMs = 0, maxGapFrames = 50 } = {}) {
    this.maxFrames = maxFrames;
    this.maxGapFrames = maxGapFrames;
    this.lateToleranceMs = lateToleranceMs;
    this.frames = new Map();
    this.nextSeq = null;
    this.stats = { received: 0, late: 0, duplicates: 0, gaps: 0, overflow: 0, resets: 0, discontinuities: 0 };
  }

  reset() {
    this.frames.clear();
    this.nextSeq = null;
    this.stats.resets++;
  }

  get size() { return this.frames.size; }

  /**
   * Insert a frame. A second frame with the same seq but a different tier is
   * kept as `frame.xfadeFrom` (old tier) for a seamless crossfade at a tier switch.
   * Returns 'ok' | 'late' | 'dup' | 'reset'.
   */
  insert(frame, nowServerMs) {
    let result = 'ok';
    if (this.nextSeq !== null) {
      // A large backwards jump means the host restarted the stream.
      if (frame.seq + 1000 < this.nextSeq || frame.seq > this.nextSeq + 100000) {
        this.reset();
        result = 'reset';
      } else if (frame.seq < this.nextSeq) {
        this.stats.late++;
        return 'late';
      }
    }
    if (frame.playAtMs + frame.durationMs < nowServerMs - this.lateToleranceMs) {
      this.stats.late++;
      return 'late';
    }
    const existing = this.frames.get(frame.seq);
    if (existing) {
      if (existing.tier !== frame.tier) {
        frame.xfadeFrom = existing;
        this.frames.set(frame.seq, frame);
        return result;
      }
      this.stats.duplicates++;
      return 'dup';
    }
    this.frames.set(frame.seq, frame);
    this.stats.received++;
    if (this.nextSeq === null) this.nextSeq = frame.seq;
    if (this.frames.size > this.maxFrames) {
      // Overflow: drop the oldest frames (skip ahead).
      const seqs = [...this.frames.keys()].sort((a, b) => a - b);
      const excess = this.frames.size - this.maxFrames;
      for (let i = 0; i < excess; i++) this.frames.delete(seqs[i]);
      this.stats.overflow += excess;
      this.nextSeq = seqs[excess];
    }
    return result;
  }

  /**
   * Pop the frames to schedule, in order, whose playAtMs < horizonServerMs.
   * Missing frames become { gap: true, seq, playAtMs?, durationMs } entries
   * (the player plays silence for them). Frames already too late are dropped.
   */
  pop(nowServerMs, horizonServerMs, out = []) {
    if (this.nextSeq === null || this.frames.size === 0) return out;
    let guard = 0;
    while (this.frames.size > 0 && guard++ < 1000) {
      const f = this.frames.get(this.nextSeq);
      if (f) {
        if (f.playAtMs >= horizonServerMs) break;
        this.frames.delete(this.nextSeq);
        this.nextSeq++;
        if (f.playAtMs + f.durationMs * 0.5 < nowServerMs - this.lateToleranceMs) {
          this.stats.late++;
          continue;
        }
        out.push(f);
        continue;
      }
      // Missing seq: is any later frame already due? Then the gap is final.
      const later = this.earliestAfter(this.nextSeq);
      if (!later) break;
      const missing = later.seq - this.nextSeq;
      const dur = later.durationMs;
      if (missing > this.maxGapFrames) {
        // Not loss but a pause/restart of the host's capture: jump over it.
        // (The player sees the timeline jump and resyncs with a fade.)
        this.stats.discontinuities++;
        this.nextSeq = later.seq;
        continue;
      }
      const gapStart = later.playAtMs - missing * dur;
      if (gapStart >= horizonServerMs) break;
      // Emit one gap marker per missing frame (bounded) so the timeline stays intact.
      for (let s = this.nextSeq; s < later.seq; s++) {
        const playAtMs = later.playAtMs - (later.seq - s) * dur;
        if (playAtMs >= horizonServerMs) { this.nextSeq = s; return out; }
        this.stats.gaps++;
        out.push({ gap: true, seq: s, playAtMs, durationMs: dur, tier: later.tier });
      }
      this.nextSeq = later.seq;
    }
    return out;
  }

  /**
   * Put already-popped (but not yet audible) frames back, e.g. after a hard
   * resync stopped their scheduled sources, so they are re-scheduled on the
   * corrected timeline instead of being lost.
   */
  unpop(frames) {
    let minSeq = this.nextSeq;
    for (const f of frames) {
      if (f.gap) continue;
      if (!this.frames.has(f.seq)) this.frames.set(f.seq, f);
      if (minSeq === null || f.seq < minSeq) minSeq = f.seq;
    }
    this.nextSeq = minSeq;
  }

  /** Recompute every buffered frame's playout time (latency or delay changed). */
  retime(fn) {
    for (const f of this.frames.values()) f.playAtMs = fn(f);
  }

  earliestAfter(seq) {
    let best = null;
    for (const f of this.frames.values()) {
      if (f.seq > seq && (!best || f.seq < best.seq)) best = f;
    }
    return best;
  }

  /** ms of audio buffered ahead of `nowServerMs` (based on the newest frame). */
  bufferedMs(nowServerMs) {
    let maxEnd = -Infinity;
    for (const f of this.frames.values()) maxEnd = Math.max(maxEnd, f.playAtMs + f.durationMs);
    return maxEnd === -Infinity ? 0 : Math.max(0, maxEnd - nowServerMs);
  }
}
