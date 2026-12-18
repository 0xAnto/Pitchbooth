const WAV_HEADER_BYTES = 44, BYTES_PER_SAMPLE = 2, BITS_PER_SAMPLE = 16, PCM_FORMAT_CODE = 1, FORMAT_CHUNK_BYTES = 16;
const INT16_MIN = -32768, INT16_MAX = 32767, INT16_SCALE = 32768;
const RENDER_BLOCK_FRAMES = 128, BLOCKS_PER_BATCH = 375, BATCH_FRAMES = BLOCKS_PER_BATCH * RENDER_BLOCK_FRAMES;

export function encodeWav(channels, sampleRate) {
  const channelCount = channels.length, frameCount = channels[0].length, dataBytes = frameCount * channelCount * BYTES_PER_SAMPLE;
  const view = new DataView(new ArrayBuffer(WAV_HEADER_BYTES + dataBytes));
  const writeFourCharacters = (offset, text) => { for (let i = 0; i < 4; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  writeFourCharacters(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true); writeFourCharacters(8, "WAVE");
  writeFourCharacters(12, "fmt "); view.setUint32(16, FORMAT_CHUNK_BYTES, true);
  view.setUint16(20, PCM_FORMAT_CODE, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * BYTES_PER_SAMPLE, true);
  view.setUint16(32, channelCount * BYTES_PER_SAMPLE, true);
  view.setUint16(34, BITS_PER_SAMPLE, true);
  writeFourCharacters(36, "data"); view.setUint32(40, dataBytes, true);
  for (let frame = 0, offset = WAV_HEADER_BYTES; frame < frameCount; frame++) {
    for (let channel = 0; channel < channelCount; channel++, offset += BYTES_PER_SAMPLE) {
      view.setInt16(offset, Math.max(INT16_MIN, Math.min(INT16_MAX, Math.round(channels[channel][frame] * INT16_SCALE))), true);
    }
  }
  return view.buffer;
}

function joinBatches(batches) {
  let totalFrames = 0;
  for (const batch of batches) totalFrames += batch.channels[0].length;
  return batches[batches.length - 1].channels.map((_, channel) => {
    const joined = new Float32Array(totalFrames);
    let offset = 0;
    for (const batch of batches) { joined.set(batch.channels[channel], offset); offset += batch.channels[channel].length; }
    return joined;
  });
}

export function startTap(tapNode) {
  const batches = [];
  const recording = new Promise(resolve => {
    tapNode.port.onmessage = ({ data: batch }) => {
      batches.push(batch);
      if (!batch.isLast) return;
      resolve({ channels: joinBatches(batches), firstSampleFrame: batches[0].firstSampleFrame });
    };
  });
  tapNode.port.postMessage("start");
  return { stop() { tapNode.port.postMessage("stop"); return recording; } };
}

if (typeof AudioWorkletProcessor !== "undefined") {
  registerProcessor("tap", class TapProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.channelCount = options.channelCount ?? 2;
      this.port.onmessage = ({ data: command }) => {
        if (command === "start") { this.recording = true; this.batchBuffers = null; }
        if (command === "stop" && this.recording) { this.recording = false; this.hasEnded = true; this.sendBatch(true); }
      };
    }
    emptyChannelBuffers() {
      return Array.from({ length: this.channelCount }, () => new Float32Array(0));
    }
    sendBatch(isLast) {
      const channels = (this.batchBuffers ?? this.emptyChannelBuffers()).map(buffer => buffer.subarray(0, this.framesWritten));
      this.port.postMessage({ firstSampleFrame: this.batchBuffers ? this.batchFirstFrame : currentFrame, channels, isLast }, channels.map(channel => channel.buffer));
      this.batchBuffers = null;
    }
    process([input]) {
      if (!this.recording) return !this.hasEnded;
      if (!this.batchBuffers) {
        this.batchBuffers = Array.from({ length: this.channelCount }, () => new Float32Array(BATCH_FRAMES));
        this.batchFirstFrame = currentFrame;
        this.framesWritten = 0;
      }
      if (input.length) this.batchBuffers.forEach((buffer, channel) => buffer.set(input[channel] ?? input[0], this.framesWritten));
      this.framesWritten += RENDER_BLOCK_FRAMES;
      if (this.framesWritten === BATCH_FRAMES) this.sendBatch(false);
      return true;
    }
  });
}
