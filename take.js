import { detectPitch, pitchMarks } from "./dsp.js";
import { detectPitchNeural } from "./pitch-nn.js";
import { denoise } from "./denoise.js";
import { GATE_THRESHOLD_MIN_DB, GATE_THRESHOLD_MAX_DB } from "./fx.js";

const TAKE_PEAK_LEVEL = 0.9;
const LEVEL_FRAME_SECONDS = 0.05, NOISE_PERCENTILE = 0.05, LOUD_VOICE_PERCENTILE = 0.9, DIGITAL_SILENCE_DB = -120;
const GATE_ABOVE_NOISE_DB = 10, GATE_BELOW_LOUD_VOICE_DB = 20;

export function normalizedToPeak(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const gain = peak > 0 ? TAKE_PEAK_LEVEL / peak : 1;
  return samples.map(value => value * gain);
}

function frameLevelsDb(monoSamples, sampleRate) {
  const frameLength = Math.round(LEVEL_FRAME_SECONDS * sampleRate), levels = [];
  for (let frameStart = 0; frameStart + frameLength <= monoSamples.length; frameStart += frameLength) {
    let sumOfSquares = 0;
    for (let i = frameStart; i < frameStart + frameLength; i++) sumOfSquares += monoSamples[i] * monoSamples[i];
    levels.push(10 * Math.log10(sumOfSquares / frameLength));
  }
  return levels;
}

const percentileOf = (sortedValues, fraction) => sortedValues[Math.floor(fraction * (sortedValues.length - 1))];

export function estimateGateThresholdDb(monoSamples, sampleRate) {
  const levels = frameLevelsDb(monoSamples, sampleRate).filter(levelDb => levelDb > DIGITAL_SILENCE_DB).sort((first, second) => first - second);
  if (!levels.length) return GATE_THRESHOLD_MIN_DB;
  const noiseDb = percentileOf(levels, NOISE_PERCENTILE), loudVoiceDb = percentileOf(levels, LOUD_VOICE_PERCENTILE);
  const thresholdDb = Math.min(noiseDb + GATE_ABOVE_NOISE_DB, loudVoiceDb - GATE_BELOW_LOUD_VOICE_DB);
  return Math.max(GATE_THRESHOLD_MIN_DB, Math.min(GATE_THRESHOLD_MAX_DB, thresholdDb));
}

export async function resampledTo(samples, sampleRate, targetSampleRate) {
  if (sampleRate === targetSampleRate) return samples;
  const buffer = new AudioBuffer({ length: samples.length, sampleRate, numberOfChannels: 1 });
  buffer.copyToChannel(samples, 0);
  const offlineContext = new OfflineAudioContext(1, Math.ceil(samples.length * targetSampleRate / sampleRate), targetSampleRate);
  const source = new AudioBufferSourceNode(offlineContext, { buffer });
  source.connect(offlineContext.destination);
  source.start();
  return (await offlineContext.startRendering()).getChannelData(0);
}

const percentText = fraction => Math.round(100 * fraction) + " %";

let previousAnalysis = Promise.resolve();

export function analyseTake(rawSamples, sampleRate, options) {
  const analysis = previousAnalysis.then(() => runPipeline(rawSamples, sampleRate, options));
  previousAnalysis = analysis.catch(() => {});
  return analysis;
}

async function runPipeline(rawSamples, sampleRate, { denoiseEnabled, maxNoiseReductionDb, isCurrent, onProgress }) {
  if (!isCurrent()) return null;
  const notes = [];
  let monoSamples = normalizedToPeak(rawSamples);
  if (denoiseEnabled) {
    onProgress("Analysis: noise removal with DeepFilterNet, 0 %.");
    try {
      const denoised = await denoise(monoSamples, sampleRate, { maxNoiseReductionDb, onProgress: fraction => onProgress(`Analysis: noise removal with DeepFilterNet, ${percentText(fraction)}.`) });
      monoSamples = normalizedToPeak(denoised);
    } catch (error) {
      notes.push(`DeepFilterNet did not run (${error.message}).`);
    }
    if (!isCurrent()) return null;
  }
  onProgress("Analysis: pitch detection, 0 %.");
  let pitch;
  try {
    pitch = await detectPitchNeural(monoSamples, sampleRate, { onProgress: fraction => onProgress(`Analysis: pitch detection, ${percentText(fraction)}.`) });
  } catch (error) {
    if (!isCurrent()) return null;
    notes.push(`The neural pitch detector did not run (${error.message}), so the page uses the YIN pitch detector.`);
    pitch = detectPitch(monoSamples, sampleRate);
  }
  if (!isCurrent()) return null;
  const { pitchHz, hop } = pitch;
  return {
    rawSamples, monoSamples, sampleRate, pitchHz, hop, notes,
    markPositions: pitchMarks(monoSamples, sampleRate, pitchHz, hop),
    gateThresholdDb: estimateGateThresholdDb(monoSamples, sampleRate),
  };
}
