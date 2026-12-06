// Calibration click track: replaces the audio with a short 1.5 kHz click at
// every whole second of the shared clock, so every device knows exactly when
// each click should be heard (k*1000 + latency + delay).

export class ClickTrack {
  constructor(rate = 48000) {
    this.rate = rate;
    this.pos = -1;
  }

  reset() { this.pos = -1; }

  /** Overwrite an interleaved stereo Int16 block that starts at `startMs` (shared clock). */
  write(samples, startMs) {
    const n = samples.length / 2;
    const blockMs = (n / this.rate) * 1000;
    const next = Math.ceil(startMs / 1000) * 1000;
    const startAt = next < startMs + blockMs ? Math.round(((next - startMs) * this.rate) / 1000) : -1;
    const len = Math.round(this.rate * 0.02);
    const decay = this.rate * 0.0042;
    for (let i = 0; i < n; i++) {
      if (i === startAt) this.pos = 0;
      let v = 0;
      if (this.pos >= 0 && this.pos < len) {
        v = Math.sin((2 * Math.PI * 1500 * this.pos) / this.rate) * Math.exp(-this.pos / decay) * 0.8;
        this.pos++;
      } else {
        this.pos = -1;
      }
      const s = Math.round(v * 32767);
      samples[2 * i] = s;
      samples[2 * i + 1] = s;
    }
  }
}
