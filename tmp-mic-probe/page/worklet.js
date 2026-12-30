class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) this.port.postMessage({ n: ch.length, peak: ch.reduce((m, v) => Math.max(m, Math.abs(v)), 0) });
    return true;
  }
}
registerProcessor("tap", Tap);
