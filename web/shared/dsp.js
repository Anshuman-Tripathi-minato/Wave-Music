// Tier conversion DSP: stereo->mono downmix and 2:1 decimation with a
// windowed-sinc low-pass. Both keep state across frames so frame boundaries
// stay sample-continuous (no clicks). Pure module.

/** Average L/R into mono. Returns a new Int16Array (frames long). */
export function downmixToMono(interleaved, out) {
  const frames = interleaved.length >> 1;
  const mono = out && out.length >= frames ? out : new Int16Array(frames);
  for (let i = 0, j = 0; i < frames; i++, j += 2) {
    mono[i] = (interleaved[j] + interleaved[j + 1]) >> 1;
  }
  return mono;
}

/** Streaming 2:1 decimator (48 kHz -> 24 kHz) with a 31-tap low-pass at ~0.45 * output Nyquist band edge. */
export class Decimator2 {
  constructor(taps = 31) {
    this.taps = taps;
    this.h = makeLowpass(taps, 0.23); // cutoff as fraction of input rate (0.23 * 48k = 11 kHz)
    this.hist = new Float32Array(taps - 1);
    this.phase = 0;
  }

  reset() {
    this.hist.fill(0);
    this.phase = 0;
  }

  /** input: mono Int16Array at the input rate. Returns Int16Array at half rate. */
  process(input) {
    const n = input.length;
    const T = this.taps;
    const work = new Float32Array(T - 1 + n);
    work.set(this.hist, 0);
    for (let i = 0; i < n; i++) work[T - 1 + i] = input[i];
    const outLen = Math.floor((n - this.phase + 1) / 2);
    const out = new Int16Array(outLen);
    const h = this.h;
    let o = 0;
    for (let i = this.phase; i < n; i += 2) {
      let acc = 0;
      const base = i; // work index of the oldest sample in the window ending at input[i]
      for (let k = 0; k < T; k++) acc += h[k] * work[base + k];
      out[o++] = acc > 32767 ? 32767 : acc < -32768 ? -32768 : Math.round(acc);
    }
    // Outputs are taken at even *global* input indices; carry the parity over.
    this.phase = (this.phase + n) % 2;
    this.hist.set(work.subarray(n, n + T - 1));
    return o === outLen ? out : out.subarray(0, o);
  }
}

export function makeLowpass(taps, cutoff) {
  const h = new Float32Array(taps);
  const M = taps - 1;
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const x = n - M / 2;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / M) + 0.08 * Math.cos((4 * Math.PI * n) / M);
    h[n] = sinc * w;
    sum += h[n];
  }
  for (let n = 0; n < taps; n++) h[n] /= sum;
  return h;
}

/** Linear-ramp gain over the first/last `rampSamples` of a planar Float32 channel. */
export function applyFade(channel, rampSamples, fadeIn) {
  const n = Math.min(rampSamples, channel.length);
  if (fadeIn) for (let i = 0; i < n; i++) channel[i] *= i / n;
  else for (let i = 0; i < n; i++) channel[channel.length - 1 - i] *= i / n;
}

/** Peak level (0..1) of an Int16 buffer. */
export function peakLevel(int16) {
  let p = 0;
  for (let i = 0; i < int16.length; i++) {
    const v = int16[i] < 0 ? -int16[i] : int16[i];
    if (v > p) p = v;
  }
  return p / 32768;
}
