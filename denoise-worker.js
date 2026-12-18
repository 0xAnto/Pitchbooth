import { initSync, df_create, df_get_frame_length, df_process_frame } from "./vendor/deepfilternet/df.js";

const MODEL_SAMPLE_RATE = 48000;
const MODEL_DELAY_FRAMES = 3;
const PROGRESS_FRAME_INTERVAL = 50;
const RESAMPLER_HALF_WIDTH = 32;

onmessage = ({ data: { wasmModule, modelBytes, monoSamples, sampleRate, maxNoiseReductionDb } }) => {
  initSync(wasmModule);
  const state = df_create(new Uint8Array(modelBytes), maxNoiseReductionDb);
  const frameLength = df_get_frame_length(state);
  const outputDelaySamples = MODEL_DELAY_FRAMES * frameLength;
  const modelRateSamples = resample(monoSamples, sampleRate, MODEL_SAMPLE_RATE, Math.round(monoSamples.length * MODEL_SAMPLE_RATE / sampleRate));
  const frameCount = Math.ceil((modelRateSamples.length + outputDelaySamples) / frameLength);
  const input = new Float32Array(frameCount * frameLength), output = new Float32Array(frameCount * frameLength);
  input.set(modelRateSamples);
  for (let frame = 0; frame < frameCount; frame++) {
    output.set(df_process_frame(state, input.subarray(frame * frameLength, (frame + 1) * frameLength)), frame * frameLength);
    if (frame % PROGRESS_FRAME_INTERVAL === 0) postMessage(frame / frameCount);
  }
  postMessage(1);
  const denoisedSamples = resample(output.subarray(outputDelaySamples, outputDelaySamples + modelRateSamples.length), MODEL_SAMPLE_RATE, sampleRate, monoSamples.length);
  postMessage({ denoisedSamples }, [denoisedSamples.buffer]);
};

function greatestCommonDivisor(first, second) {
  return second ? greatestCommonDivisor(second, first % second) : first;
}

function resample(samples, fromRate, toRate, outputLength) {
  if (fromRate === toRate) return samples.slice(0, outputLength);
  const divisor = greatestCommonDivisor(fromRate, toRate);
  const upFactor = toRate / divisor, downFactor = fromRate / divisor, tapCount = 2 * RESAMPLER_HALF_WIDTH;
  const cutoffRatio = Math.min(1, toRate / fromRate);
  const tapsOfEachPhase = new Float32Array(upFactor * tapCount);
  for (let phase = 0; phase < upFactor; phase++) {
    for (let tap = 0; tap < tapCount; tap++) {
      const distanceToOutputPosition = tap - RESAMPLER_HALF_WIDTH + 1 - phase / upFactor;
      const hannWindow = 0.5 + 0.5 * Math.cos(Math.PI * distanceToOutputPosition / RESAMPLER_HALF_WIDTH);
      tapsOfEachPhase[phase * tapCount + tap] = distanceToOutputPosition ? hannWindow * Math.sin(Math.PI * cutoffRatio * distanceToOutputPosition) / (Math.PI * distanceToOutputPosition) : cutoffRatio;
    }
  }
  const output = new Float32Array(outputLength);
  for (let outputIndex = 0; outputIndex < outputLength; outputIndex++) {
    const firstInputIndex = Math.floor(outputIndex * downFactor / upFactor) - RESAMPLER_HALF_WIDTH + 1, firstTapOfPhase = (outputIndex * downFactor % upFactor) * tapCount;
    let sum = 0;
    for (let tap = 0; tap < tapCount; tap++) sum += (samples[firstInputIndex + tap] || 0) * tapsOfEachPhase[firstTapOfPhase + tap];
    output[outputIndex] = sum;
  }
  return output;
}
