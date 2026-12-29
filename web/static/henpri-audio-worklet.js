// AudioWorklet sink for HENPRI's PCM stream.
// Loaded from a real static URL (some mobile browsers reject blob: worklets).
class HenpriPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.max(8192, Math.round(sampleRate * 1.0));
    this.ring = new Float32Array(this.capacity * 2);
    this.readFrames = 0;
    this.writeFrames = 0;
    this.paused = false;
    this.started = false;
    // Hold ~300ms before first playback (or after an underrun).  Capacity
    // alone does not create a cushion: the consumer normally drains it to
    // near zero within a few callbacks.  Raise the cushion on underrun.
    this.prebufferFrames = Math.round(sampleRate * 0.3);
    this.maxPrebufferFrames = Math.round(sampleRate * 0.6);
    this.underrunFrames = 0;
    this.processCalls = 0;
    this.maxLeadFrames = Math.max(4096, Math.round(sampleRate * 0.75));
    this.trimToFrames = Math.max(2048, Math.round(sampleRate * 0.45));
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "paused") {
        this.paused = !!msg.value;
        if (this.paused) {
          this.readFrames = this.writeFrames;
          this.started = false;
        }
        return;
      }
      if (msg.type !== "pcm" || !msg.samples) return;
      const pcm = msg.samples;
      const frames = msg.frames | 0;
      if (!frames) return;
      const after = this.writeFrames - this.readFrames + frames;
      if (after > this.maxLeadFrames) {
        this.readFrames = this.writeFrames + frames - this.trimToFrames;
      }
      for (let i = 0; i < frames; i += 1) {
        const pos = (this.writeFrames % this.capacity) * 2;
        this.writeFrames += 1;
        this.ring[pos] = pcm[i * 2];
        this.ring[pos + 1] = pcm[i * 2 + 1];
      }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const left = out[0];
    const right = out[1];
    if (!left || !right) return true;
    if (this.paused) {
      this.started = false;
      left.fill(0);
      right.fill(0);
      return true;
    }
    const n = left.length;
    const avail = this.writeFrames - this.readFrames;
    if (!this.started) {
      if (avail < this.prebufferFrames) {
        left.fill(0);
        right.fill(0);
        return true;
      }
      this.started = true;
    }
    const use = Math.min(n, Math.max(0, avail));
    for (let i = 0; i < use; i += 1) {
      const pos = (this.readFrames % this.capacity) * 2;
      this.readFrames += 1;
      left[i] = this.ring[pos];
      right[i] = this.ring[pos + 1];
    }
    if (use < n) {
      this.underrunFrames += n - use;
      this.started = false;
      this.prebufferFrames = Math.min(
        this.maxPrebufferFrames,
        this.prebufferFrames + Math.round(sampleRate * 0.1)
      );
      left.fill(0, use);
      right.fill(0, use);
    }
    this.processCalls += 1;
    if (this.processCalls % 256 === 0) {
      this.port.postMessage({
        type: "stats",
        underrunFrames: this.underrunFrames,
        queuedMs: Math.round(1000 * Math.max(0, this.writeFrames - this.readFrames) / sampleRate),
        prebufferMs: Math.round(1000 * this.prebufferFrames / sampleRate),
      });
    }
    return true;
  }
}

registerProcessor("henpri-pcm", HenpriPcmProcessor);
