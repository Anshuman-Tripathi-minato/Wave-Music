// AudioWorklet: turns the captured tab audio (48 kHz float, 128-sample render
// quanta) into 20 ms Int16 interleaved stereo blocks (960 frames) and posts
// them, with a running block index, to the main thread (buffers transferred).

const FRAMES = 960;

class WaveCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(FRAMES * 2);
    this.pos = 0;
    this.index = 0;
    this.peakL = 0;
    this.peakR = 0;
  }

  process(inputs) {
    const input = inputs[0];
    const n = input && input[0] ? input[0].length : 128;
    const L = input && input[0];
    const R = input && (input[1] || input[0]);
    for (let i = 0; i < n; i++) {
      // No input (track muted/ended) still produces silence so the timeline never stalls.
      const l = L ? L[i] : 0;
      const r = R ? R[i] : 0;
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      if (al > this.peakL) this.peakL = al;
      if (ar > this.peakR) this.peakR = ar;
      const j = this.pos * 2;
      this.block[j] = l >= 1 ? 32767 : l <= -1 ? -32768 : (l * 32767) | 0;
      this.block[j + 1] = r >= 1 ? 32767 : r <= -1 ? -32768 : (r * 32767) | 0;
      if (++this.pos === FRAMES) {
        this.port.postMessage(
          { pcm: this.block.buffer, index: this.index++, peakL: this.peakL, peakR: this.peakR, t: currentTime },
          [this.block.buffer],
        );
        this.block = new Int16Array(FRAMES * 2);
        this.pos = 0;
        this.peakL = 0;
        this.peakR = 0;
      }
    }
    return true;
  }
}

registerProcessor('wave-capture', WaveCapture);
